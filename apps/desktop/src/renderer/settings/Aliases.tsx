// A workspace shares one set of aliases. Only a change of destination affects existing work,
// so a rename or a new description saves directly and a model or effort change goes to review.
import * as Dialog from "@radix-ui/react-dialog";
import {
  type AliasImpact,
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
import { useDialogEscape } from "../useDialogEscape.ts";
import {
  type Details,
  firstDetails,
  kinds,
  nextDetails,
  type ReadPage,
  reviewAlias,
  type Summary,
  totals,
} from "./aliasReview.ts";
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

type Review = {
  original: ModelAlias;
  alias: ModelAlias;
  summary: Summary;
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
  reading: boolean,
): { title: MessageKey; action: MessageKey; back: MessageKey } {
  if (review)
    return { title: "alias.review", action: "alias.apply", back: "alias.back" };
  if (reading)
    return { title: "alias.edit", action: "alias.loading", back: "alias.back" };
  if (!original)
    return {
      title: "alias.add",
      action: "alias.create",
      back: "dialog.cancel",
    };
  return {
    title: "alias.edit",
    action: changedModel ? "alias.review" : "settings.save",
    back: "dialog.cancel",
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
  const [details, setDetails] = useState<Details | null>(null);
  const [reading, setReading] = useState(false);
  const generation = useRef(0);
  const [includeThreads, setIncludeThreads] = useState(true);
  const [confirm, setConfirm] = useState<"discard" | "delete" | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<MessageKey | null>(null);
  const returnFocus = useRef<HTMLElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const actionRef = useRef<HTMLButtonElement>(null);
  const shown = details ?? review;
  // A second Enter must not apply an unseen change. Leave focus alone if the
  // member moved to another control while the preview was loading.
  useLayoutEffect(() => {
    const active = document.activeElement;
    if (shown && (active === document.body || active === actionRef.current))
      titleRef.current?.focus();
  }, [shown]);
  const model = models.find(({ id }) => id === pick?.modelId);
  const stale = aliasChanged(original, aliases);
  const { metadata, changedModel, dirty, warning } = draftChange(
    draft,
    original,
    model,
    ready,
    stale,
  );

  // A disconnect or changed choice invalidates the whole review, even after reconnecting.
  useLayoutEffect(() => {
    if (warning) {
      setReading(false);
      setDetails(null);
      setReview(null);
    }
    return () => {
      generation.current++;
    };
  }, [warning]);

  function close() {
    if (busy) return;
    if (reading || review) {
      generation.current++;
      setReading(false);
      if (details) setDetails(null);
      else setReview(null);
      return;
    }
    if (!dirty) return onClose();
    returnFocus.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    setConfirm("discard");
  }

  const content = useDialogEscape(close);
  const pending = busy || reading;
  const disabled = pending || !!warning || !dirty || !metadata.name || !pick;
  const { title, action, back } = labelsFor(
    original,
    changedModel,
    review,
    reading,
  );

  async function preview() {
    if (disabled || !original || !pick) return;
    const alias = {
      id: original.id,
      ...metadata,
      modelId: pick.modelId,
      effort: pick.effort,
    };
    const mine = ++generation.current;
    setReading(true);
    setError(null);
    const read: ReadPage = async (after) => {
      const result = await onAlias("model/previewAlias", {
        alias,
        after: after ?? undefined,
      });
      return mine === generation.current ? result : null;
    };
    const result =
      review && details
        ? await nextDetails(read, review.summary, details, includeThreads)
        : await reviewAlias(read);
    if (!result || mine !== generation.current) return;
    setReading(false);
    if (typeof result === "string") {
      setDetails(null);
      setReview(null);
      setError(result);
    } else if ("counts" in result)
      setReview({ original, alias, summary: result });
    else setDetails(result);
  }

  async function submit() {
    if (disabled || !pick) return;
    if (original && changedModel && !review) return preview();
    setBusy(true);
    setError(null);
    const result = await save(pick);
    setBusy(false);
    if (typeof result === "string") {
      setError(result);
      setReview(null);
    } else onClose();
  }

  async function save({ modelId, effort }: ModelSelection) {
    if (!original)
      return onAlias("model/createAlias", { ...metadata, modelId, effort });
    if (!review)
      return onAlias("model/updateAlias", { id: original.id, ...metadata });
    return onAlias("model/upgradeAlias", {
      alias: review.alias,
      revision: review.summary.revision,
      includeThreads,
    });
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

  const editor = (
    <>
      <div
        className="min-h-0 overflow-y-auto rounded-t-xl p-5 max-[320px]:px-2 short:flex-none"
        key={title}
      >
        <Dialog.Title
          ref={titleRef}
          tabIndex={-1}
          className="mb-5 title outline-none max-[480px]:mb-3"
        >
          {t(title)}
        </Dialog.Title>
        {review ? (
          <Impact
            review={review}
            models={models}
            includeThreads={includeThreads}
            onInclude={setIncludeThreads}
            onDetails={(exceptions) =>
              setDetails(
                firstDetails(review.summary, includeThreads, exceptions),
              )
            }
            busy={busy}
          />
        ) : (
          <AliasFields
            draft={draft}
            models={models}
            model={model}
            kept={original?.modelId ?? null}
            busy={pending}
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
        className="flex flex-wrap items-center justify-end gap-2 px-5 pb-5 max-[320px]:px-2 data-[review=true]:border-line data-[review=true]:border-t data-[review=true]:pt-4"
        data-review={!!review}
      >
        {original && !review && (
          <IconButton
            label={t("alias.remove")}
            className="me-auto"
            disabled={pending || !ready || stale}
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
          onClick={close}
        >
          {t(back)}
        </button>
        <button
          ref={actionRef}
          type="button"
          className={primaryButton}
          aria-disabled={disabled}
          onClick={submit}
        >
          {pending && <Spinner />}
          {t(action)}
        </button>
      </div>
    </>
  );

  return (
    <Dialog.Root open onOpenChange={close}>
      <Dialog.Portal>
        <Dialog.Overlay className={`${dialogOverlay} z-50`} />
        <Dialog.Content
          ref={content}
          aria-describedby={undefined}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            opener.current?.focus();
          }}
          className="dialog-panel flex h-fit max-w-[520px] flex-col bg-window"
        >
          {details ? (
            <ReviewDetails
              titleRef={titleRef}
              actionRef={actionRef}
              details={details}
              includeThreads={includeThreads}
              reading={reading}
              onBack={close}
              onNext={preview}
            />
          ) : (
            editor
          )}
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
            afterConfirm={() => opener.current}
          />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function ReviewDetails({
  titleRef,
  actionRef,
  details,
  includeThreads,
  reading,
  onBack,
  onNext,
}: {
  titleRef: RefObject<HTMLHeadingElement | null>;
  actionRef: RefObject<HTMLButtonElement | null>;
  details: Details;
  includeThreads: boolean;
  reading: boolean;
  onBack: () => void;
  onNext: () => void;
}) {
  const end = details.offset + details.items.length;
  return (
    <>
      <div
        className="min-h-0 overflow-y-auto rounded-t-xl p-5 max-[320px]:px-2 short:flex-none"
        key={details.offset}
      >
        <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
          <Dialog.Title
            ref={titleRef}
            tabIndex={-1}
            className="title outline-none"
          >
            {t(details.exceptions ? "alias.exceptions" : "alias.work")}
          </Dialog.Title>
          <span className="text-fg-2 text-ui tabular-nums" role="status">
            {t(details.items.length === 1 ? "alias.position" : "alias.range", {
              start: (details.offset + 1).toLocaleString("en"),
              end: end.toLocaleString("en"),
              total: details.total.toLocaleString("en"),
            })}
          </span>
        </div>
        <ImpactList items={details.items} includeThreads={includeThreads} />
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 border-line border-t px-5 py-4 max-[320px]:px-2">
        <button type="button" className={secondaryButton} onClick={onBack}>
          {t("alias.summary")}
        </button>
        {end < details.total && (
          <button
            ref={actionRef}
            type="button"
            className={secondaryButton}
            aria-disabled={reading}
            onClick={onNext}
          >
            {reading && <Spinner />}
            {t("alias.next")}
          </button>
        )}
      </div>
    </>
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
  review: { original, alias: destinationAlias, summary },
  models,
  includeThreads,
  onInclude,
  onDetails,
  busy,
}: {
  review: Review;
  models: Model[];
  includeThreads: boolean;
  onInclude: (include: boolean) => void;
  onDetails: (exceptions: boolean) => void;
  busy: boolean;
}) {
  const model = models.find(({ id }) => id === destinationAlias.modelId);
  const { first: preview, counts } = summary;
  const { total, blocked, adapted } = totals(summary, includeThreads);
  return (
    <div className="grid gap-4 wrap-anywhere max-[480px]:gap-2">
      <div className="grid gap-1">
        <p className="font-semibold">{destinationAlias.name}</p>
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
          <dt className="text-fg-3">{t("alias.from")}</dt>
          <dd className="text-fg-2">{destination(original, models)}</dd>
          <dt className="text-fg-3">{t("alias.to")}</dt>
          <dd>{destination(destinationAlias, models)}</dd>
        </dl>
      </div>
      {counts.thread.total > 0 && (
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
      {total === 0 ? (
        <p className="text-fg-2">{t("alias.empty")}</p>
      ) : total <= SHORTLIST ? (
        <ImpactList items={preview.items} includeThreads={includeThreads} />
      ) : (
        <div className="grid gap-2">
          <div className="overflow-x-auto">
            <table
              aria-label={t("alias.work")}
              className="w-full wrap-normal text-end tabular-nums max-[320px]:text-small"
            >
              <thead className="text-fg-2 text-ui">
                <tr>
                  <th scope="col" className="text-start font-medium">
                    {t("alias.work")}
                  </th>
                  <th scope="col" className="ps-3 font-medium max-[320px]:ps-1">
                    {t("alias.switch")}
                  </th>
                  <th scope="col" className="ps-3 font-medium max-[320px]:ps-1">
                    {t("alias.stay")}
                  </th>
                </tr>
              </thead>
              <tbody>
                {kinds.map((kind) => {
                  const row = counts[kind];
                  if (!row.total) return null;
                  const stay =
                    kind === "thread" && !includeThreads
                      ? row.total
                      : row.blocked;
                  return (
                    <tr key={kind} className="border-line border-t">
                      <th scope="row" className="py-1 text-start font-normal">
                        {t(`alias.${kind}sCount`)}
                      </th>
                      <td>{(row.total - stay).toLocaleString("en")}</td>
                      <td>{stay.toLocaleString("en")}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {blocked > 0 && (
            <p className="text-waiting text-ui">
              {t(blocked === 1 ? "alias.blockedOne" : "alias.blockedMany", {
                count: blocked.toLocaleString("en"),
              })}
            </p>
          )}
          {adapted > 0 && (
            <p className="text-waiting text-ui">
              {t(adapted === 1 ? "alias.adaptedOne" : "alias.adaptedMany", {
                count: adapted.toLocaleString("en"),
              })}
            </p>
          )}
          <div className="flex flex-wrap gap-4 text-ui">
            <button
              type="button"
              className="link"
              disabled={busy}
              onClick={() => onDetails(false)}
            >
              {t("alias.details")}
            </button>
            {blocked + adapted > 0 && (
              <button
                type="button"
                className="link"
                disabled={busy}
                onClick={() => onDetails(true)}
              >
                {t("alias.viewExceptions")}
              </button>
            )}
          </div>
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
    </div>
  );
}

function ImpactList({
  items,
  includeThreads,
}: {
  items: AliasImpact[];
  includeThreads: boolean;
}) {
  return (
    <ul className="divide-y divide-line wrap-anywhere">
      {items.map((item) => {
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
                {t(
                  item.blocked
                    ? item.inherited
                      ? "alias.blockedInherited"
                      : "alias.blocked"
                    : "alias.reference",
                )}
              </p>
            )}
          </li>
        );
      })}
    </ul>
  );
}
