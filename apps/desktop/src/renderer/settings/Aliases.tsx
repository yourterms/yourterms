// A workspace shares one set of aliases. Only a change of destination affects existing work,
// so a rename or a new description saves directly and a model or effort change goes to review.
import * as Dialog from "@radix-ui/react-dialog";
import {
  type ClientResult,
  MAX_ALIAS_DESCRIPTION,
  MAX_ALIAS_NAME,
  MAX_MODEL_ALIASES,
  type Model,
  type ModelAlias,
  type ModelSelection,
} from "@yourterms/protocol";
import {
  type RefObject,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  effortLabel,
  ModelField,
  ModelPicker,
  ModelWarnings,
} from "../agent/ModelPicker.tsx";
import { modelIssue, SHORTLIST, sameSelection } from "../agent/models.ts";
import { IconButton } from "../IconButton.tsx";
import { ChevronDownIcon, Spinner, TrashIcon } from "../icons.tsx";
import { dialogOverlay, primaryButton, secondaryButton } from "../look.ts";
import { type MessageKey, t } from "../messages.ts";
import { ConfirmDialog } from "../sidebar/ConfirmDialog.tsx";
import type { SettingsProps } from "./Settings.tsx";

type AliasProps = Pick<SettingsProps, "aliases" | "models" | "onAlias">;

function destination(pick: ModelSelection, models: Model[]) {
  const model = models.find(({ id }) => id === pick.modelId);
  const name = model
    ? `${model.displayName} · ${model.provider.name}`
    : t("settings.modelGone", { id: pick.modelId });
  return `${name} · ${effortLabel(pick.effort)}`;
}

export function Aliases(props: SettingsProps) {
  const { aliases, models, connection, modelsVerified } = props;
  const ready = connection.state === "ready" && modelsVerified;
  const [expanded, setExpanded] = useState(false);
  const [editing, setEditing] = useState<ModelAlias | "new" | null>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const add = useRef<HTMLButtonElement>(null);
  const full = aliases.length >= MAX_MODEL_ALIASES;
  return (
    <section className="my-6">
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-semibold text-body">{t("alias.title")}</h3>
        <button
          ref={add}
          type="button"
          className={secondaryButton}
          aria-disabled={!ready || full}
          onClick={(event) => {
            if (!ready || full) return;
            opener.current = event.currentTarget;
            setEditing("new");
          }}
        >
          {t("alias.add")}
        </button>
      </div>
      <p className="mt-1 text-fg-3 text-ui">{t("alias.hint")}</p>
      {full && <p className="mt-1 text-fg-2 text-ui">{t("alias.limit")}</p>}
      <ul className="divide-y divide-line">
        {(expanded ? aliases : aliases.slice(0, SHORTLIST)).map((alias) => (
          <li
            key={alias.id}
            className="flex items-center justify-between gap-2 py-3"
          >
            <div className="grid min-w-0 gap-1">
              <span className="wrap-anywhere font-medium">{alias.name}</span>
              <span className="truncate text-fg-2 text-ui">
                {destination(alias, models)}
              </span>
              {alias.description && (
                <span className="truncate text-fg-3 text-ui">
                  {alias.description}
                </span>
              )}
            </div>
            <button
              type="button"
              className={secondaryButton}
              aria-label={t("alias.editOf", { name: alias.name })}
              aria-disabled={!ready}
              onClick={(event) => {
                if (!ready) return;
                opener.current = event.currentTarget;
                setEditing(alias);
              }}
            >
              {t("alias.edit")}
            </button>
          </li>
        ))}
      </ul>
      {aliases.length > SHORTLIST && (
        <button
          type="button"
          className="link"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded
            ? t("appSettings.showFewer")
            : t("alias.showAll", { count: aliases.length })}
        </button>
      )}
      {editing && (
        <AliasEditor
          {...props}
          original={editing === "new" ? null : editing}
          ready={ready}
          opener={opener}
          onClose={() => {
            if (!opener.current?.isConnected) opener.current = add.current;
            setEditing(null);
          }}
        />
      )}
    </section>
  );
}

type Preview = ClientResult<"model/previewAlias">;
type Review = {
  original: ModelAlias;
  alias: ModelAlias;
  preview: Preview;
  page: number;
  hasThreads: boolean;
};

function aliasChanged(original: ModelAlias | null, aliases: ModelAlias[]) {
  if (!original) return false;
  const current = aliases.find(({ id }) => id === original.id);
  return (
    !current ||
    original.name !== current.name ||
    original.description !== current.description ||
    !sameSelection(original, current)
  );
}

function labelsFor(
  original: ModelAlias | null,
  changedModel: boolean,
  review: Review | null,
): { title: MessageKey; action: MessageKey } {
  if (review)
    return {
      title: "alias.review",
      action: review.preview.next ? "alias.next" : "alias.apply",
    };
  if (!original) return { title: "alias.add", action: "alias.create" };
  return {
    title: "alias.edit",
    action: changedModel ? "alias.review" : "settings.save",
  };
}

function draftChange(
  draft: Draft,
  original: ModelAlias | null,
  model: Model | undefined,
  ready: boolean,
  stale: boolean,
) {
  const { name, description, pick } = draft;
  const metadata = { name: name.trim(), description: description.trim() };
  const changedModel =
    pick?.modelId !== original?.modelId || pick?.effort !== original?.effort;
  const dirty =
    changedModel ||
    metadata.name !== (original?.name ?? "") ||
    metadata.description !== (original?.description ?? "");
  let warning: MessageKey | null = null;
  if (!ready) warning = "appSettings.modelsUnavailable";
  else if (stale) warning = "alias.changed";
  else if (changedModel && pick) warning = modelIssue(pick, model);
  return { metadata, changedModel, dirty, warning };
}

const field =
  "w-full rounded-lg border border-line-strong bg-window px-3 text-body focus:focus-ring";

function AliasEditor({
  original,
  aliases,
  models,
  onAlias,
  ready,
  opener,
  onClose,
}: AliasProps & {
  original: ModelAlias | null;
  ready: boolean;
  opener: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState<Draft>({
    name: original?.name ?? "",
    description: original?.description ?? "",
    pick: original,
  });
  const { pick } = draft;
  const [review, setReview] = useState<Review | null>(null);
  const [includeThreads, setIncludeThreads] = useState(true);
  const [confirm, setConfirm] = useState<"discard" | "delete" | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<MessageKey | null>(null);
  const returnFocus = useRef<HTMLElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  // A second Enter must not apply a change before the member has seen its consequences.
  useLayoutEffect(() => {
    if (review) titleRef.current?.focus();
  }, [review]);
  const model = models.find(({ id }) => id === pick?.modelId);
  const stale = aliasChanged(original, aliases);
  const { metadata, changedModel, dirty, warning } = draftChange(
    draft,
    original,
    model,
    ready,
    stale,
  );

  function close() {
    if (busy) return;
    if (!dirty) return onClose();
    returnFocus.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    setConfirm("discard");
  }

  const disabled = busy || !!warning || !dirty || !metadata.name || !pick;
  const { title, action } = labelsFor(original, changedModel, review);

  async function submit() {
    if (disabled || !pick) return;
    setBusy(true);
    setError(null);
    const result = await save(pick);
    setBusy(false);
    if (typeof result === "string") {
      setError(result);
      setReview(null);
    } else if (result) onClose();
  }

  async function save({ modelId, effort }: ModelSelection) {
    if (!original)
      return onAlias("model/createAlias", { ...metadata, modelId, effort });
    if (!changedModel)
      return onAlias("model/updateAlias", { id: original.id, ...metadata });
    // Each cursor carries the previous page's revision. Only the final revision can be applied.
    if (review?.preview.next === null)
      return onAlias("model/upgradeAlias", {
        alias: review.alias,
        revision: review.preview.revision,
        includeThreads,
      });
    const alias = { id: original.id, ...metadata, modelId, effort };
    const preview = await onAlias("model/previewAlias", {
      alias,
      after: review?.preview.next ?? undefined,
    });
    if (typeof preview === "string") return preview;
    setReview({
      original,
      alias,
      preview,
      page: (review?.page ?? 0) + 1,
      hasThreads:
        review?.hasThreads ||
        preview.items.some(({ kind }) => kind === "thread"),
    });
    return null;
  }

  const deleting = confirm === "delete" ? original : null;
  async function confirmClose(): Promise<MessageKey | null> {
    if (deleting) {
      if (stale) return "alias.changed";
      const result = await onAlias("model/deleteAlias", { id: deleting.id });
      if (typeof result === "string") return result;
    }
    onClose();
    return null;
  }
  const issue = warning ?? error;

  return (
    <Dialog.Root open onOpenChange={close}>
      <Dialog.Portal>
        <Dialog.Overlay className={`${dialogOverlay} z-50`} />
        <Dialog.Content
          aria-describedby={undefined}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            opener.current?.focus();
          }}
          className="fixed top-1/2 left-1/2 z-50 flex max-h-[calc(100vh-64px)] w-[min(520px,calc(100vw-32px))] -translate-x-1/2 -translate-y-1/2 flex-col rounded-xl bg-window text-fg shadow-xl"
        >
          <Dialog.Title
            ref={titleRef}
            tabIndex={-1}
            className="mx-5 mt-5 title outline-none"
          >
            {t(title)}
          </Dialog.Title>
          <div className="min-h-0 overflow-y-auto p-5" key={review?.page ?? 0}>
            {review ? (
              <Impact
                review={review}
                models={models}
                includeThreads={includeThreads}
                onInclude={setIncludeThreads}
                busy={busy}
              />
            ) : (
              <AliasFields
                draft={draft}
                models={models}
                model={model}
                kept={original?.modelId ?? null}
                busy={busy}
                onChange={(next) => {
                  setDraft(next);
                  setError(null);
                }}
              />
            )}
          </div>
          {issue && (
            <p role="alert" className="px-5 pb-3 text-ui">
              {t(issue)}
            </p>
          )}
          <div
            className="flex items-center justify-end gap-2 px-5 pb-5 data-review:border-line data-review:border-t data-review:pt-4"
            data-review={review ? "" : undefined}
          >
            {original && !review && (
              <IconButton
                label={t("alias.remove")}
                className="me-auto"
                disabled={busy || !ready || !!stale}
                onClick={(event) => {
                  returnFocus.current = event.currentTarget;
                  setConfirm("delete");
                }}
              >
                <TrashIcon />
              </IconButton>
            )}
            <button
              type="button"
              className={secondaryButton}
              aria-disabled={busy}
              onClick={() => {
                if (busy) return;
                if (review) setReview(null);
                else close();
              }}
            >
              {t(review ? "alias.back" : "dialog.cancel")}
            </button>
            <button
              type="button"
              className={primaryButton}
              aria-disabled={disabled}
              onClick={submit}
            >
              {busy && <Spinner />}
              {t(action)}
            </button>
          </div>
          <ConfirmDialog
            open={confirm !== null}
            onOpenChange={() => setConfirm(null)}
            {...(deleting
              ? {
                  title: t("alias.removeTitle", { name: deleting.name }),
                  description: t("alias.removeHint"),
                  confirm: "alias.remove",
                }
              : {
                  title: t("discard.title"),
                  description: t("discard.description"),
                  cancel: "discard.keepEditing",
                  confirm: "discard.confirm",
                })}
            danger
            onConfirm={confirmClose}
            returnFocus={returnFocus}
            afterConfirm={opener}
          />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

type Draft = { name: string; description: string; pick: ModelSelection | null };

function AliasFields({
  draft,
  models,
  model,
  kept,
  busy,
  onChange,
}: {
  draft: Draft;
  models: Model[];
  model: Model | undefined;
  kept: string | null;
  busy: boolean;
  onChange: (draft: Draft) => void;
}) {
  const { name, description, pick } = draft;
  const modelField = useId();
  return (
    <fieldset disabled={busy} className="grid min-w-0 gap-4">
      <label className="grid gap-1">
        <span className="font-medium">{t("alias.name")}</span>
        <input
          value={name}
          onChange={(e) => onChange({ ...draft, name: e.target.value })}
          maxLength={MAX_ALIAS_NAME}
          className={`${field} h-8`}
        />
      </label>
      <label className="grid gap-1">
        <span className="font-medium">{t("alias.description")}</span>
        <textarea
          rows={2}
          value={description}
          onChange={(e) => onChange({ ...draft, description: e.target.value })}
          maxLength={MAX_ALIAS_DESCRIPTION}
          className={`${field} resize-none py-2`}
        />
      </label>
      <div className="grid min-w-0 gap-1">
        <span id={modelField} className="font-medium">
          {t("alias.model")}
        </span>
        <ModelPicker
          value={pick}
          kept={kept}
          models={models}
          onChange={(pick) => onChange({ ...draft, pick })}
        >
          {pick ? (
            <ModelField
              model={model}
              selection={pick}
              valueId={`${modelField}-value`}
              aria-labelledby={modelField}
              aria-describedby={`${modelField}-value`}
            />
          ) : (
            <button
              type="button"
              className={`${secondaryButton} justify-between`}
            >
              {t("modelPicker.title")}
              <ChevronDownIcon />
            </button>
          )}
        </ModelPicker>
        {!pick &&
          !models.some(({ shown, forAgents }) => shown && forAgents) && (
            <p className="text-fg-2 text-ui">{t("newAgent.modelOff")}</p>
          )}
      </div>
    </fieldset>
  );
}

function Impact({
  review: { original, alias: destinationAlias, preview, page, hasThreads },
  models,
  includeThreads,
  onInclude,
  busy,
}: {
  review: Review;
  models: Model[];
  includeThreads: boolean;
  onInclude: (include: boolean) => void;
  busy: boolean;
}) {
  const model = models.find(({ id }) => id === destinationAlias.modelId);
  return (
    <div className="grid gap-4 wrap-anywhere">
      <div className="grid gap-1">
        <p className="font-semibold">{destinationAlias.name}</p>
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
          <dt className="text-fg-3">{t("alias.from")}</dt>
          <dd className="text-fg-2">{destination(original, models)}</dd>
          <dt className="text-fg-3">{t("alias.to")}</dt>
          <dd>{destination(destinationAlias, models)}</dd>
        </dl>
      </div>
      {hasThreads && (
        <div className="grid gap-1">
          <label className="flex items-center gap-2 font-medium">
            <input
              type="checkbox"
              className="size-4 accent-[var(--color-accent)]"
              checked={includeThreads}
              disabled={busy}
              onChange={(e) => onInclude(e.target.checked)}
            />
            {t("alias.threads")}
          </label>
          {!includeThreads && (
            <p className="text-fg-2 text-ui">{t("alias.exclusions")}</p>
          )}
        </div>
      )}
      <div className="grid gap-2 text-fg-2 text-ui">
        <p>{t("alias.timing")}</p>
        <ModelWarnings
          provider={preview.providerChange ? model?.provider.name : undefined}
          smallerContext={preview.smallerContext}
          losesImages={preview.losesImages}
        />
      </div>
      <div>
        <div className="flex items-center justify-between gap-2">
          <h3 className="font-semibold">{t("alias.work")}</h3>
          {(page > 1 || preview.next) && (
            <span className="text-fg-3 text-ui">
              {t("alias.page", { page })}
            </span>
          )}
        </div>
        {preview.items.length === 0 && (
          <p className="mt-1 text-fg-2">{t("alias.empty")}</p>
        )}
        <ul className="divide-y divide-line">
          {preview.items.map((item) => {
            const excluded = item.kind === "thread" && !includeThreads;
            return (
              <li key={`${item.kind}:${item.id}`} className="grid gap-1 py-2">
                <div className="text-fg-3 text-ui">
                  {[
                    t(`alias.${item.kind}`),
                    item.kind !== "agent" && item.agentName,
                    item.inherited && t("alias.inherited"),
                    item.archived && t("alias.archived"),
                    excluded && t("alias.excluded"),
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </div>
                <span className={excluded ? "text-fg-3" : undefined}>
                  {item.name}
                </span>
                {!excluded && (item.blocked || item.adaptAnswer) && (
                  <p className="text-ui text-waiting">
                    {t(item.blocked ? "alias.blocked" : "alias.reference")}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}
