import * as Dialog from "@radix-ui/react-dialog";
import {
  type Agent,
  type ClientParams,
  MAX_MCP_SERVER_NAME,
  type McpServer,
  type McpServerProposal,
} from "@yourterms/protocol";
import { type RefObject, useId, useState } from "react";
import { IconButton } from "../IconButton.tsx";
import { CloseIcon, Spinner } from "../icons.tsx";
import {
  dialogOverlay,
  primaryButton,
  secondaryButton,
  textField,
} from "../look.ts";
import { type MessageKey, t } from "../messages.ts";
import { Problem } from "../Problem.tsx";
import type { AgentMenu } from "../runner/agentMenu.ts";
import { useDialogEscape } from "../useDialogEscape.ts";
import { revealField } from "./tabParts.tsx";

type Transport = ClientParams<"mcpServer/add">["transport"];

const lines =
  "min-h-16 resize-y rounded-lg border border-line-strong bg-window px-3 py-2 font-mono text-ui";

// Add connection: a name, then an address with optional headers and the member's own OAuth
// client, or a local command with its arguments and environment variables. Secrets go to the host
// and never come back. The host saves the server whatever happens, and the dialog closes once it
// is added: one that wants a browser sign-in is listed with Sign in on its row, as Claude adds a
// connector first and connects it apart, so the dialog never waits on a browser. While Add is on
// its way it holds, with its spinner, as the confirmations do. In short windows the title and
// buttons scroll with the fields. A Connect card opens the form filled with the agent's proposal
// for the member to complete.
export function AddServerDialog({
  open,
  onOpenChange,
  agent,
  proposal,
  menu,
  onAdded,
  returnFocus,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  agent: Agent;
  /** What a Connect card proposed, filled in for the member; null for an empty form. */
  proposal: McpServerProposal | null;
  menu: AgentMenu;
  /** The server as the host saved it, before any sign-in. */
  onAdded: (server: McpServer) => void;
  returnFocus?: RefObject<HTMLElement | null>;
}) {
  const id = useId();
  const [form, setForm] = useState(() => fromProposal(proposal));
  const [adding, setAdding] = useState(false);
  const change = (next: boolean) => adding || onOpenChange(next);
  const content = useDialogEscape(change);
  const [error, setError] = useState<MessageKey | null>(null);
  // Each opening starts from the proposal, or empty.
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setForm(fromProposal(proposal));
      setError(null);
    }
  }
  const transport = transportOf(form);
  const problem = problemsOf(form);
  const valid = serverName.test(form.name) && transport !== null;
  const set = (change: Partial<Form>) => setForm({ ...form, ...change });

  return (
    // While Add is on its way the dialog holds, as a confirmation does, so a Cancel never leaves a
    // connection added behind it or answers a Connect card after it closed.
    <Dialog.Root open={open} onOpenChange={change}>
      <Dialog.Portal>
        <Dialog.Overlay className={`${dialogOverlay} z-50`} />
        <Dialog.Content
          ref={content}
          onCloseAutoFocus={(event) => {
            if (!returnFocus) return;
            event.preventDefault();
            returnFocus.current?.focus();
          }}
          className="dialog-panel flex h-fit max-w-[480px] flex-col"
        >
          <div className="ps-6 pe-14 pt-5">
            <Dialog.Title className="title">
              {t("addServer.title")}
            </Dialog.Title>
            <Dialog.Description className="mt-1 text-fg-3 text-ui">
              {t("addServer.description", { name: agent.name })}
            </Dialog.Description>
          </div>
          <form
            className="mt-4 flex min-h-0 flex-col short:flex-none"
            onSubmit={async (event) => {
              event.preventDefault();
              if (!valid || !transport || adding) return;
              setAdding(true);
              setError(null);
              const added = await menu.addServer({
                agentId: agent.id,
                name: form.name,
                transport,
              });
              setAdding(false);
              if (typeof added === "string") {
                setError(added);
                return;
              }
              onAdded(added);
              onOpenChange(false);
            }}
          >
            <div className="grid min-h-0 gap-4 overflow-y-auto scroll-py-1 px-6 pb-4">
              <Field
                id={`${id}-name`}
                label="addServer.name"
                hint="addServer.nameHint"
                problem={problem.name}
              >
                <input
                  id={`${id}-name`}
                  onFocus={revealField}
                  value={form.name}
                  onChange={(event) => set({ name: event.target.value })}
                  className={textField}
                />
              </Field>
              <fieldset className="grid gap-1">
                <legend className="mb-1 font-medium">
                  {t("addServer.type")}
                </legend>
                <div className="flex flex-wrap gap-1 rounded-lg bg-surface-2 p-0.5">
                  {(["http", "stdio"] as const).map((type) => (
                    <label
                      key={type}
                      className={`control relative flex min-h-8 flex-1 items-center justify-center rounded-row px-1 py-1 text-center font-medium text-ui has-focus-visible:focus-ring ${form.type === type ? "bg-card shadow-sm" : "text-fg-2 hover:text-fg"}`}
                    >
                      <input
                        type="radio"
                        name={`${id}-type`}
                        checked={form.type === type}
                        onChange={() => set({ type })}
                        className="absolute inset-0 size-full opacity-0"
                      />
                      {t(
                        type === "http" ? "addServer.http" : "addServer.stdio",
                      )}
                    </label>
                  ))}
                </div>
              </fieldset>
              {form.type === "http" ? (
                <>
                  <Field
                    id={`${id}-url`}
                    label="addServer.url"
                    problem={problem.url}
                  >
                    <input
                      id={`${id}-url`}
                      type="url"
                      placeholder="https://"
                      value={form.url}
                      onChange={(event) => set({ url: event.target.value })}
                      className={textField}
                    />
                  </Field>
                  <Field
                    id={`${id}-headers`}
                    label="addServer.headers"
                    hint="addServer.headersHint"
                    problem={problem.headers}
                  >
                    <textarea
                      id={`${id}-headers`}
                      onFocus={revealField}
                      value={form.headers}
                      onChange={(event) => set({ headers: event.target.value })}
                      className={lines}
                    />
                  </Field>
                  <p className="-mb-2 text-fg-3 text-ui">
                    {t("addServer.clientHint")}
                  </p>
                  <Field id={`${id}-client`} label="addServer.clientId">
                    <input
                      id={`${id}-client`}
                      value={form.clientId}
                      onChange={(event) =>
                        set({ clientId: event.target.value })
                      }
                      className={textField}
                    />
                  </Field>
                  <Field id={`${id}-secret`} label="addServer.clientSecret">
                    <input
                      id={`${id}-secret`}
                      type="password"
                      value={form.clientSecret}
                      onChange={(event) =>
                        set({ clientSecret: event.target.value })
                      }
                      className={textField}
                    />
                  </Field>
                </>
              ) : (
                <>
                  <Field id={`${id}-command`} label="addServer.command">
                    <input
                      id={`${id}-command`}
                      placeholder="npx"
                      value={form.command}
                      onChange={(event) => set({ command: event.target.value })}
                      className={`${textField} font-mono`}
                    />
                  </Field>
                  <Field
                    id={`${id}-args`}
                    label="addServer.args"
                    hint="addServer.argsHint"
                  >
                    <textarea
                      id={`${id}-args`}
                      onFocus={revealField}
                      value={form.args}
                      onChange={(event) => set({ args: event.target.value })}
                      className={lines}
                    />
                  </Field>
                  <Field
                    id={`${id}-env`}
                    label="addServer.env"
                    hint="addServer.envHint"
                    problem={problem.env}
                  >
                    <textarea
                      id={`${id}-env`}
                      onFocus={revealField}
                      value={form.env}
                      onChange={(event) => set({ env: event.target.value })}
                      className={lines}
                    />
                  </Field>
                </>
              )}
            </div>
            {/* The host's refusal stays in view beside the actions, whatever the fields' scroll;
                a field's own problem stays under it. */}
            <div className="grid gap-3 border-line border-t px-6 py-4">
              {error && <Problem title="addServer.failed" reason={error} />}
              <div className="flex flex-wrap justify-end gap-2">
                <Dialog.Close asChild>
                  <button
                    type="button"
                    aria-disabled={adding}
                    className={secondaryButton}
                  >
                    {t("dialog.cancel")}
                  </button>
                </Dialog.Close>
                <button
                  type="submit"
                  aria-disabled={!valid || adding}
                  className={primaryButton}
                >
                  {adding && <Spinner />}
                  {t(adding ? "addServer.adding" : "addServer.add")}
                </button>
              </div>
            </div>
          </form>
          <Dialog.Close asChild>
            <IconButton
              label={t("dialog.close")}
              aria-disabled={adding}
              className="absolute end-4 top-4"
            >
              <CloseIcon />
            </IconButton>
          </Dialog.Close>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

// A field with its label, then what is wrong with what was typed, else its hint; Add stays
// unavailable while a field has a problem.
function Field({
  id,
  label,
  hint,
  problem = null,
  children,
}: {
  id: string;
  label: MessageKey;
  hint?: MessageKey;
  problem?: MessageKey | null;
  children: React.ReactNode;
}) {
  return (
    <div className="grid gap-1">
      <label htmlFor={id} className="font-medium">
        {t(label)}
      </label>
      {children}
      {problem ? (
        <p className="text-error-fg text-ui">{t(problem)}</p>
      ) : (
        hint && <p className="text-fg-3 text-ui">{t(hint)}</p>
      )}
    </div>
  );
}

// What is wrong with each field as typed; an empty field has nothing wrong yet.
function problemsOf(
  form: Form,
): Record<"name" | "url" | "headers" | "env", MessageKey | null> {
  const url = form.url.trim();
  return {
    name:
      form.name !== "" && !serverName.test(form.name)
        ? "addServer.nameInvalid"
        : null,
    url: url !== "" && !webAddress(url) ? "addServer.urlInvalid" : null,
    headers: linesProblem(pairs(form.headers, ":"), headerName, "headers"),
    env: linesProblem(pairs(form.env, "="), envName, "env"),
  };
}

// A server's name as the protocol takes it: letters, digits, `-` and `_`, at most
// `MAX_MCP_SERVER_NAME`.
const serverName = new RegExp(`^[A-Za-z0-9_-]{1,${MAX_MCP_SERVER_NAME}}$`);

// The names the agent host accepts (`checkValues` in apps/runner/src/mcp.ts): an HTTP header's
// token, and an environment variable's name.
const headerName = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const envName = /^[A-Za-z_][A-Za-z0-9_]*$/;

function linesProblem(
  lines: Record<string, string> | null,
  name: RegExp,
  field: "headers" | "env",
): MessageKey | null {
  if (lines === null)
    return field === "headers"
      ? "addServer.headersInvalid"
      : "addServer.envInvalid";
  if (Object.keys(lines).every((key) => name.test(key))) return null;
  return field === "headers" ? "addServer.headerName" : "addServer.envName";
}

function webAddress(url: string): boolean {
  return /^https?:\/\/\S+$/.test(url) && URL.canParse(url);
}

type Form = {
  name: string;
  type: "http" | "stdio";
  url: string;
  headers: string;
  clientId: string;
  clientSecret: string;
  command: string;
  args: string;
  env: string;
};

function fromProposal(proposal: McpServerProposal | null): Form {
  const transport = proposal?.transport;
  return {
    name: proposal?.name ?? "",
    type: transport?.type ?? "http",
    url: transport?.type === "http" ? transport.url : "",
    headers: "",
    clientId: "",
    clientSecret: "",
    command: transport?.type === "stdio" ? transport.command : "",
    args: transport?.type === "stdio" ? transport.args.join("\n") : "",
    env: "",
  };
}

// The transport the form describes, or null while it is incomplete or a line cannot be read.
function transportOf(form: Form): Transport | null {
  if (form.type === "stdio") {
    const env = pairs(form.env, "=");
    const command = form.command.trim();
    if (command === "" || linesProblem(env, envName, "env") !== null || !env)
      return null;
    return { type: "stdio", command, args: nonEmptyLines(form.args), env };
  }
  const headers = pairs(form.headers, ":");
  const url = form.url.trim();
  if (
    !webAddress(url) ||
    linesProblem(headers, headerName, "headers") !== null ||
    !headers
  )
    return null;
  const id = form.clientId.trim();
  const secret = form.clientSecret.trim();
  return {
    type: "http",
    url,
    headers,
    oauthClient:
      id === "" ? null : { id, secret: secret === "" ? null : secret },
  };
}

function nonEmptyLines(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

// `Name: value` or `NAME=value` lines; null when a line has no name before its separator.
function pairs(text: string, separator: string): Record<string, string> | null {
  const result: Record<string, string> = {};
  for (const line of nonEmptyLines(text)) {
    const at = line.indexOf(separator);
    const name = line.slice(0, at).trim();
    if (at <= 0 || name === "") return null;
    result[name] = line.slice(at + 1).trim();
  }
  return result;
}
