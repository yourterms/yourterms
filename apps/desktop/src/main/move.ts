import { app, type BrowserWindow, dialog } from "electron";

/**
 * A released Mac app opened from anywhere but an Applications folder, as from Downloads or its
 * disk image, offers in a sheet on its window to move there (docs/releasing.md#the-macos-app).
 * Electron's call copies it there and opens it again from there. It never replaces a YourTerms
 * already in Applications, which by default it would trash unasked, so a branch's build cannot
 * take a release's place; and a move that does not happen says so in a second sheet. A checkout's
 * builds, branch images included, say 0.0.0 (docs/releasing.md#versions) and offer nothing.
 */
export async function offerMove(window: BrowserWindow): Promise<void> {
  if (app.getVersion() === "0.0.0" || app.isInApplicationsFolder()) return;
  const { response } = await dialog.showMessageBox(window, {
    message: "Move YourTerms to your Applications folder?",
    detail: "YourTerms moves itself there and opens again.",
    buttons: ["Move to Applications", "Not now"],
    defaultId: 0,
    cancelId: 1,
  });
  if (response !== 0) return;
  let installed = false;
  let moved = false;
  try {
    moved = app.moveToApplicationsFolder({
      conflictHandler: () => {
        installed = true;
        return false;
      },
    });
  } catch {
    // Electron throws when the copy fails, as on a full disk; the sheet below says so.
  }
  if (moved) return;
  await dialog.showMessageBox(window, {
    message:
      "YourTerms could not move to your Applications folder and is still running from where you opened it.",
    detail: installed
      ? "Your Applications folder already has YourTerms, which stays as it is. To replace it, quit YourTerms and drag this one onto the Applications folder."
      : undefined,
  });
}
