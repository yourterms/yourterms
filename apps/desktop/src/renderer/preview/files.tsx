// The preview's files page (`/preview.html?files`): the sample files of src/renderer/viewer/fixtures
// (no real data) as a message shows them, each opening the viewer, and as the composer shows them
// before Send, one uploading and one refused.
import type { AgentFile } from "@yourterms/protocol";
import { useEffect, useState } from "react";
import type { Attachment } from "../attachments.ts";
import { AttachmentChips, type FileRead, SentFiles } from "../chat/Files.tsx";
import { FileViewerHost } from "../viewer/FileViewer.tsx";
import accounts from "../viewer/fixtures/annual-accounts.pdf?url";
import receipt from "../viewer/fixtures/receipt.jpg?url";
import scanned from "../viewer/fixtures/scanned-receipt.pdf?url";
import notes from "../viewer/fixtures/vat-notes.md?url";
import { ConversationPlace } from "../viewer/store.ts";

const samples: [name: string, url: string | null, mediaType: string][] = [
  ["receipt.jpg", receipt, "image/jpeg"],
  ["annual-accounts.pdf", accounts, "application/pdf"],
  ["scanned-receipt.pdf", scanned, "application/pdf"],
  ["vat-notes.md", notes, "text/markdown"],
  ["ledger-2026-10.xlsx", null, ""],
  ["voice-memo.mp3", null, "audio/mpeg"],
];

async function bytesOf(url: string | null): Promise<Uint8Array> {
  if (url === null) return new TextEncoder().encode("sample bytes");
  return new Uint8Array(await (await fetch(url)).arrayBuffer());
}

const files: AgentFile[] = samples.map(([name, , mediaType]) => ({
  id: name,
  name,
  path: `/workspace/samples/${name}`,
  size: 24_000,
  mediaType,
}));

async function read(fileId: string): Promise<FileRead> {
  const sample = samples.find(([name]) => name === fileId);
  const file = files.find((each) => each.id === fileId);
  if (!sample || !file) return { error: "file.gone" };
  const bytes = await bytesOf(sample[1]);
  return { file: { ...file, size: bytes.length }, bytes };
}

// The composer's files: an image, a PDF uploading, a Markdown file and one refused.
const drafted: [string, string, string, "added" | "uploading"][] = [
  ["receipt.jpg", receipt, "image/jpeg", "added"],
  ["annual-accounts.pdf", accounts, "application/pdf", "uploading"],
  ["vat-notes.md", notes, "text/markdown", "added"],
];

export function FilesPreview() {
  const [chips, setChips] = useState<Attachment[]>([]);
  useEffect(() => {
    void Promise.all(
      drafted.map(
        async ([name, url, type, state]): Promise<Attachment> => ({
          id: name,
          name,
          state,
          file: new File(
            [(await bytesOf(url)) as Uint8Array<ArrayBuffer>],
            name,
            {
              type,
            },
          ),
        }),
      ),
    ).then((list) =>
      setChips([
        ...list,
        {
          id: "tiff",
          name: "scan-2026.tiff",
          state: "failed",
          error: "attach.tooLarge",
        },
      ]),
    );
  }, []);
  return (
    <ConversationPlace.Provider value="in Anna’s chat">
      <main className="grid min-h-screen content-start gap-8 bg-window p-8">
        <SentFiles
          files={files}
          shared={{
            sender: { name: "Anna", color: "teal", kind: "agent" },
            at: Date.parse("2026-12-06T10:42:00"),
          }}
          onRead={read}
        />
        <div className="max-w-2xl rounded-2xl border border-line-strong bg-card shadow-composer">
          <AttachmentChips
            attachments={chips}
            onAdd={() => {}}
            onRemove={(id) =>
              setChips((was) => was.filter((chip) => chip.id !== id))
            }
          />
          <p className="px-4 py-3 text-fg-3">Message Anna</p>
        </div>
      </main>
      <FileViewerHost />
    </ConversationPlace.Provider>
  );
}
