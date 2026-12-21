import * as Popover from "@radix-ui/react-popover";
import type {
  Model,
  ModelAlias,
  ModelSelection,
  ReasoningEffort,
} from "@yourterms/protocol";
import {
  type ComponentProps,
  type KeyboardEvent,
  type ReactNode,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { windowLabel } from "../chat/context.ts";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronIcon,
  ChevronUpIcon,
  SearchIcon,
  Spinner,
} from "../icons.tsx";
import { primaryButton, searchField, selectTrigger } from "../look.ts";
import { menuPadding } from "../menu.ts";
import { type MessageKey, t } from "../messages.ts";
import { matchesAll, searchWords } from "../search.ts";
import {
  effortIssue,
  folded,
  MAX_ROWS,
  PAGE,
  pickable,
  providerSections,
  SHORTLIST,
  searchModels,
  selectionOf,
  staleAlias,
  switchWarnings,
} from "./models.ts";

/**
 * A row of the list: a model, "N more models" (`more`), Show fewer (`fewer`), or, past the most a
 * list shows, how many more the search can narrow to (`cap`).
 */
type Option =
  | {
      kind: "model";
      key: string;
      model: Model;
      alias?: ModelAlias;
      inherit?: boolean;
    }
  | {
      kind: "more" | "fewer" | "cap";
      key: string;
      list: string;
      count: number;
    };

type Group = { provider: Model["provider"] | null; options: Option[] };
type Apply =
  | ((selection: ModelSelection) => void)
  | ((selection: ModelSelection) => Promise<MessageKey | null>);

type PickerProps = {
  value: ModelSelection | null;
  kept?: string | null;
  models: Model[];
  aliases?: ModelAlias[];
  /** Existing work affected by the switch, for disclosure before applying. */
  from?: ModelSelection[];
  fresh?: boolean;
  inherit?: {
    selection: ModelSelection;
    onPick: () => Promise<MessageKey | null>;
  };
  onChange: Apply;
  onManage?: () => void;
  boundary?: Element | null;
  note?: ReactNode;
};

const modelOption = (model: Model): Option => ({
  kind: "model",
  key: `m:${model.id}`,
  model,
});

/** What a fold's row reads: "N more models", Show fewer, or that the search narrows the rest. */
function foldLabel(option: {
  kind: "more" | "fewer" | "cap";
  count: number;
}): string {
  if (option.kind === "fewer") return t("modelPicker.fewer");
  if (option.kind === "cap")
    return t("modelPicker.cap", { count: String(option.count) });
  return option.count === 1
    ? t("modelPicker.moreOne")
    : t("modelPicker.more", { count: String(option.count) });
}

/** The search's results as one list, keyed apart from the providers' sections. */
const SEARCH = "search";

/** A retirement day, `YYYY-MM-DD`, as the member's locale writes a date: 12 Jan 2027. */
export function retirementDay(day: string): string {
  return new Intl.DateTimeFormat(undefined, {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${day}T00:00:00Z`));
}

// The model picker, as VS Code designs its own: a popover anchored to its trigger, with a search
// field first that spans every provider, then one section per provider in one scrolling list,
// each with its first models and the rest under "N more models" (50 at a time up to 200, past
// which the search narrows them, so a long list stays quick, and Show fewer folds it again), and
// a details pane beside the list (below it in narrow windows) for the highlighted model. It lists the models
// switched on on the Models page and the agent's saved model `kept` (`pickable`); a search
// replaces the sections with matches, each naming its provider, 50 at a time. A model that cannot
// run an agent shows, but cannot be picked, and its details say why. The field keeps focus: typing
// searches, the arrow keys move, Enter takes the member to effort and the action (or unfolds
// "N more models") and Escape closes. `note` heads it, such as which agents a pick saves for. With
// `onManage`, Manage models… opens the Models page; with `boundary`, the picker stays
// inside that element, such as the dialog it opens from.
export function ModelPicker({
  children,
  ...props
}: PickerProps & {
  /** The trigger: a button, which the picker anchors to. */
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>{children}</Popover.Trigger>
      <Popover.Portal>
        {/* Mounted only while open, so each opening starts with an empty search. */}
        <PickerContent {...props} close={() => setOpen(false)} />
      </Popover.Portal>
    </Popover.Root>
  );
}

function optionLists(
  models: Model[],
  offered: Model[],
  aliases: ModelAlias[],
  value: ModelSelection | null,
  inherit: PickerProps["inherit"],
  query: string,
  limits: Record<string, number>,
) {
  // A list's rows up to its limit, then "N more models" (past `MAX_ROWS`, a row saying the search
  // narrows them), and Show fewer once it shows more than at first.
  function listOptions(key: string, all: Model[], initial: number): Option[] {
    const limit = limits[key] ?? initial;
    const { rows, more } = folded(all, value?.modelId ?? null, limit);
    const kind = limit < MAX_ROWS ? ("more" as const) : ("cap" as const);
    return [
      ...rows.map(modelOption),
      ...(more > 0
        ? [{ kind, key: `more:${key}`, list: key, count: more }]
        : []),
      ...(limit > initial
        ? [{ kind: "fewer" as const, key: `fewer:${key}`, list: key, count: 0 }]
        : []),
    ];
  }

  const searching = query.trim() !== "";
  const words = searchWords(query);
  const byId = new Map(offered.map((model) => [model.id, model]));
  const named = aliases.flatMap((alias): Option[] => {
    const model = byId.get(alias.modelId);
    if (!model || (!model.shown && alias.id !== value?.aliasId)) return [];
    if (
      words.length &&
      !matchesAll(
        `${alias.name} ${alias.description} ${model.displayName} ${model.provider.name}`,
        words,
      )
    )
      return [];
    return [{ kind: "model", model, key: `a:${alias.id}`, alias }];
  });
  const inherited =
    inherit && models.find(({ id }) => id === inherit.selection.modelId);
  const defaults: Option[] =
    inherited && !searching
      ? [{ kind: "model", key: "inherit", model: inherited, inherit: true }]
      : [];
  const groups: Group[] = searching
    ? [
        {
          provider: null,
          options: listOptions(SEARCH, searchModels(offered, query), PAGE),
        },
      ]
    : providerSections(offered).map(({ provider, models: all }) => ({
        provider,
        options: listOptions(provider.id, all, SHORTLIST),
      }));
  return { defaults, named, groups, searching };
}

function selectedKey(value: ModelSelection | null) {
  return value?.aliasId
    ? `a:${value.aliasId}`
    : value
      ? `m:${value.modelId}`
      : "inherit";
}

function PickerContent({
  value,
  kept = value?.modelId ?? null,
  models,
  aliases = [],
  from = [],
  inherit,
  fresh,
  boundary,
  note,
  onChange,
  onManage,
  close,
}: PickerProps & { close: () => void }) {
  const offered = pickable(models, kept);
  const [query, setQuery] = useState("");
  // How many rows each list shows: a provider's section by its ID, the search's results by SEARCH.
  const [limits, setLimits] = useState<Record<string, number>>({});
  const checked = selectedKey(value);
  const stale = staleAlias(value, aliases);
  const [active, setActive] = useState(checked);
  // The model the details show while a fold's row is highlighted: the last one highlighted.
  const [described, setDescribed] = useState(checked);
  // After a click the pointer crosses other rows on its way to the details. Keep the choice still.
  const [pinned, setPinned] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<MessageKey | null>(null);
  const controls = useRef<HTMLDivElement>(null);
  // Manage models… takes focus to the Models page, so closing does not put it back on the trigger.
  const managing = useRef(false);
  const field = useRef<HTMLInputElement>(null);
  const list = useId();

  const { defaults, named, groups, searching } = optionLists(
    models,
    offered,
    aliases,
    value,
    inherit,
    query,
    limits,
  );
  const options = [
    ...defaults,
    ...named,
    ...groups.flatMap((group) => group.options),
  ];
  const current = options.find(({ key }) => key === active) ?? options[0];
  const index = current === undefined ? -1 : options.indexOf(current);
  const details =
    current?.kind === "model"
      ? current
      : options.find((option) => option.key === described);
  const idOf = (option: Option) => `${list}-${options.indexOf(option)}`;

  function highlight(option: Option) {
    setActive(option.key);
    if (option.kind === "model") setDescribed(option.key);
    setError(null);
  }

  function choose(option: Option, keyboard = false) {
    if (option.kind === "model") {
      highlight(option);
      setPinned(true);
      if (keyboard)
        controls.current?.querySelector<HTMLElement>("select,button")?.focus();
      return;
    }
    const initial = option.list === SEARCH ? PAGE : SHORTLIST;
    if (option.kind === "fewer")
      setLimits({ ...limits, [option.list]: initial });
    if (option.kind === "more") unfold(option.list, initial);
  }

  // Unfolding keeps the highlight in place: on the first model it showed.
  function unfold(key: string, initial: number) {
    const shown = new Set(
      options.flatMap((each) =>
        each.kind === "model" && !each.alias && !each.inherit
          ? [each.model.id]
          : [],
      ),
    );
    const first = (
      key === SEARCH ? searchModels(offered, query) : offered
    ).find(
      (model) =>
        (key === SEARCH || model.provider.id === key) && !shown.has(model.id),
    );
    const limit = limits[key] ?? initial;
    setLimits({ ...limits, [key]: Math.min(limit + PAGE, MAX_ROWS) });
    if (first) highlight(modelOption(first));
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;
    const count = options.length;
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (step !== undefined && count > 0) {
      event.preventDefault();
      const next = options[(index + step + count) % count];
      if (next) highlight(next);
    } else if (event.key === "Enter" && current) {
      event.preventDefault();
      choose(current, true);
    }
  }

  // Radix sizes the popover after it opens. Keep the highlight in view on that
  // first layout, when the list resizes and as the arrow keys move.
  const currentId = current && idOf(current);
  useLayoutEffect(() => {
    const results = document.getElementById(list);
    const viewport = results?.parentElement;
    if (!currentId || !results || !viewport) return;
    const observer = new ResizeObserver(() =>
      document.getElementById(currentId)?.scrollIntoView({ block: "nearest" }),
    );
    observer.observe(viewport);
    observer.observe(results);
    return () => observer.disconnect();
  }, [currentId, list]);

  const row = (option: Option) => {
    const selected = option === current;
    const className = `relative flex h-8 cursor-default select-none items-center gap-2 rounded-row px-3 text-body ${selected ? "bg-selected font-medium" : ""}`;
    if (option.kind !== "model")
      return (
        // biome-ignore lint/a11y/useKeyWithClickEvents: the keys reach an option through the field (aria-activedescendant)
        <div
          key={option.key}
          id={idOf(option)}
          role="option"
          tabIndex={-1}
          aria-selected={selected}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => choose(option)}
          onMouseMove={() => !pinned && highlight(option)}
          className={`${className} text-fg-2`}
        >
          <span className="size-4 flex-none" />
          <span className="min-w-0 flex-1 truncate">{foldLabel(option)}</span>
          {option.kind === "fewer" && <ChevronUpIcon />}
          {option.kind === "more" && <ChevronIcon />}
        </div>
      );
    const { model, alias } = option;
    const size = windowLabel(model.contextWindow);
    const name = option.inherit
      ? t("modelPicker.inherit")
      : (alias?.name ?? model.displayName);
    const picked = option.key === checked && !stale;
    return (
      // biome-ignore lint/a11y/useKeyWithClickEvents: the keys reach an option through the field (aria-activedescendant)
      <div
        key={option.key}
        id={idOf(option)}
        role="option"
        tabIndex={-1}
        aria-selected={selected}
        aria-checked={picked}
        aria-disabled={!model.forAgents}
        aria-label={t("modelPicker.option", {
          name,
          size,
          provider: model.provider.name,
        })}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => choose(option)}
        onMouseMove={() => !pinned && highlight(option)}
        className={`${className} aria-disabled:text-fg-3`}
      >
        <span className="grid size-4 flex-none place-items-center">
          {picked && <CheckIcon />}
        </span>
        <span className="min-w-0 flex-1 truncate">
          {name}
          {(searching || alias) && (
            <span className="text-fg-2">{` · ${model.provider.name}`}</span>
          )}
        </span>
        {model.retiresOn !== null && <Badge>{t("modelPicker.retiring")}</Badge>}
        {!model.forAgents && <Badge>{t("modelPicker.notForAgents")}</Badge>}
        <span className="flex-none text-fg-2 text-small tabular-nums">
          {size}
        </span>
      </div>
    );
  };

  // If neither side has room for both panes, overlap the trigger by the shortfall.
  // The stacked panes need more height. Settings adds an 8px inset on each side.
  const stackedHeight = boundary
    ? "max-[512px]:min-h-[min(432px,100vh-88px)]"
    : "max-[512px]:min-h-[min(432px,100vh-56px)]";
  return (
    <Popover.Content
      align="start"
      sideOffset={4}
      collisionPadding={boundary ? 16 : menuPadding}
      collisionBoundary={boundary}
      aria-label={t("modelPicker.title")}
      onEscapeKeyDown={(event) => saving && event.preventDefault()}
      onInteractOutside={(event) => saving && event.preventDefault()}
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        field.current?.focus();
      }}
      onCloseAutoFocus={(event) => {
        // Opening a thread already focused its editor. Don't take the next keystroke back.
        if (managing.current || document.activeElement !== document.body)
          event.preventDefault();
      }}
      className={`z-50 flex h-[min(512px,var(--radix-popover-content-available-height))] min-h-[min(288px,100vh-96px)] w-[min(648px,var(--radix-popover-content-available-width))] flex-col overflow-auto rounded-xl border border-line-strong bg-card text-fg shadow-lg outline-none data-[side=bottom]:translate-y-[min(0px,var(--radix-popover-content-available-height)-100%)] data-[side=top]:translate-y-[max(0px,100%-var(--radix-popover-content-available-height))] data-[state=open]:animate-fade-in ${stackedHeight}`}
    >
      {note && (
        <div className="flex-none border-line border-b bg-sunk px-3 py-2 text-fg-2 text-small">
          {note}
        </div>
      )}
      <div
        className="flex min-h-0 flex-1 max-[512px]:flex-col short:min-h-32 short:max-[512px]:min-h-64"
        inert={saving}
      >
        <div className="grid w-1/2 min-h-0 min-w-0 flex-none grid-rows-[auto_1fr_auto] border-line border-e max-[512px]:h-2/5 max-[512px]:min-h-28 max-[512px]:w-full max-[512px]:grid-cols-[1fr_auto] max-[512px]:border-e-0 max-[512px]:border-b">
          <div className="relative mx-2 mt-2 min-w-0">
            <span className="pointer-events-none absolute inset-y-0 start-3 grid place-items-center text-fg-2">
              <SearchIcon />
            </span>
            <input
              ref={field}
              role="combobox"
              aria-label={t("modelPicker.search")}
              aria-expanded={true}
              aria-controls={list}
              aria-autocomplete="list"
              aria-activedescendant={currentId}
              placeholder={t("modelPicker.search")}
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setPinned(false);
                setError(null);
              }}
              onKeyDown={onKeyDown}
              className={searchField}
            />
          </div>
          <div className="min-h-0 overflow-y-auto scroll-py-1 p-2 max-[512px]:col-span-2">
            <div id={list} role="listbox" aria-label={t("modelPicker.title")}>
              {defaults.map(row)}
              {named.length > 0 && (
                <Section name={t("modelPicker.aliases")}>
                  {named.map(row)}
                </Section>
              )}
              {groups.map((group) =>
                group.provider === null ? (
                  group.options.map(row)
                ) : (
                  <Section key={group.provider.id} name={group.provider.name}>
                    {group.options.map(row)}
                  </Section>
                ),
              )}
            </div>
            {options.length === 0 && (
              <p role="status" className="px-2 py-1.5 text-fg-2">
                {t(onManage ? "modelPicker.noneManage" : "modelPicker.none")}
              </p>
            )}
          </div>
          {onManage && (
            <div className="border-line p-1 max-[512px]:col-start-2 max-[512px]:row-start-1 max-[512px]:border-b min-[512px]:border-t">
              <button
                type="button"
                onClick={() => {
                  managing.current = true;
                  close();
                  onManage();
                }}
                disabled={saving}
                className="control flex h-8 w-full items-center rounded-md px-2 text-start text-ui hover:bg-hover"
              >
                {t("modelPicker.manage")}
              </button>
            </div>
          )}
        </div>
        <div
          key={details?.key}
          ref={controls}
          className="min-w-0 flex-1 overflow-y-auto"
        >
          {details?.kind === "model" && (
            <Details
              model={details.model}
              alias={details.alias}
              initial={
                details.inherit && inherit
                  ? inherit.selection
                  : selectionOf(details.model, value, details.alias)
              }
              inherited={!!details.inherit}
              saving={saving}
              error={error}
              warnings={switchWarnings(models, from, details.model)}
              fresh={fresh}
              onPin={() => setPinned(true)}
              onApply={async (selection) => {
                setSaving(true);
                const failed = await (details.inherit && inherit
                  ? inherit.onPick()
                  : onChange(selection));
                setSaving(false);
                if (failed) setError(failed);
                else close();
              }}
            />
          )}
        </div>
      </div>
    </Popover.Content>
  );
}

/** A provider's section of the list: its name as a heading, then its rows. */
function Section({ name, children }: { name: string; children: ReactNode }) {
  const heading = useId();
  return (
    // biome-ignore lint/a11y/useSemanticElements: a group of a listbox's options, which a fieldset cannot hold
    <div role="group" aria-labelledby={heading} className="pb-1">
      <div
        id={heading}
        role="presentation"
        className="px-3 pt-2 pb-1 font-semibold text-fg-2 text-small uppercase tracking-wide"
      >
        {name}
      </div>
      {children}
    </div>
  );
}

/** A quiet chip on a row, such as Retiring. */
export function Badge({ children }: { children: ReactNode }) {
  return (
    <span className="inline-flex h-4 flex-none items-center rounded-full border border-line-strong px-[5px] font-semibold text-fg-2 text-small">
      {children}
    </span>
  );
}

export function effortLabel(effort?: ReasoningEffort): string {
  return t(`modelPicker.effort.${effort ?? "default"}`);
}

export function selectionLabel(
  selection: ModelSelection,
  models: Model[],
  aliases: ModelAlias[],
): string {
  const { aliasId, modelId, effort } = selection;
  const alias = aliases.find(({ id }) => id === aliasId);
  const model = models.find(({ id }) => id === modelId);
  return [
    alias?.name,
    model?.displayName ?? modelId,
    model?.provider.name,
    effort && effortLabel(effort),
  ]
    .filter(Boolean)
    .join(" · ");
}

/** Shared with the preview of an alias upgrade. Fresh work has no inherited transcript. */
export function ModelWarnings({
  provider,
  smallerContext,
  losesImages,
  fresh,
}: {
  provider?: string | undefined;
  smallerContext: boolean;
  losesImages: boolean;
  fresh?: boolean | undefined;
}) {
  if (!provider && !smallerContext && !losesImages) return null;
  return (
    <div className="grid gap-1 border-line border-t pt-2 text-small">
      {provider && (
        <>
          <p className="font-semibold">
            {t("modelPicker.providerChange", { provider })}
          </p>
          <p>
            {t(fresh ? "modelPicker.freshHistory" : "modelPicker.history", {
              provider,
            })}
          </p>
          <p>{t("modelPicker.background")}</p>
        </>
      )}
      {smallerContext && (
        <p>{t(fresh ? "modelPicker.lessContext" : "modelPicker.summarise")}</p>
      )}
      {losesImages && (
        <p>
          {t(fresh ? "modelPicker.losesImages" : "modelPicker.earlierImages")}
        </p>
      )}
      {!fresh && !losesImages && <p>{t("modelPicker.largeImages")}</p>}
    </div>
  );
}

// The details pane: the highlighted model's marketed name and provider, then what the host knows
// of it, as far as `model/list` carries it: its context as marketed, what it reads, and its
// retirement day once announced; for a model whose route refuses an agent's requests (GPT-6.2 Sol
// on OpenAI's own API), why it cannot be picked. Prices, where it runs and what is kept wait on the
// provider setups.
function Details({
  model,
  alias,
  initial,
  inherited,
  saving,
  error,
  warnings,
  fresh,
  onPin,
  onApply,
}: {
  model: Model;
  alias?: ModelAlias | undefined;
  initial: ModelSelection;
  inherited: boolean;
  saving: boolean;
  error: MessageKey | null;
  warnings: ReturnType<typeof switchWarnings>;
  fresh?: boolean | undefined;
  onPin: () => void;
  onApply: (selection: ModelSelection) => void;
}) {
  const [effort, setEffort] = useState(initial.effort);
  const fixed = alias || inherited;
  const issue = effortIssue({ modelId: model.id, effort }, model);
  const warning = issue ?? error;
  const facts: [string, string][] = [
    [
      t("modelPicker.context"),
      t("modelPicker.tokens", { size: windowLabel(model.contextWindow) }),
    ],
    [
      t("modelPicker.reads"),
      t(model.readsImages ? "modelPicker.textImages" : "modelPicker.text"),
    ],
    ...(model.retiresOn !== null
      ? [
          [t("modelPicker.retires"), retirementDay(model.retiresOn)] as [
            string,
            string,
          ],
        ]
      : []),
  ];
  return (
    <div
      aria-live="polite"
      className="grid gap-2 p-4 wrap-anywhere max-[512px]:px-3 max-[512px]:py-2"
    >
      <div className="grid gap-0.5">
        {alias && (
          <p className="font-medium text-fg-2 text-small">{alias.name}</p>
        )}
        <h3 className="font-semibold text-h3">{model.displayName}</h3>
        <p className="text-fg-2">{model.provider.name}</p>
      </div>
      {alias?.description && <p className="text-small">{alias.description}</p>}
      {!model.forAgents && <p>{t("modelPicker.notForAgentsWhy")}</p>}
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-ui">
        {facts.map(([term, value]) => (
          <div key={term} className="contents">
            <dt className="text-fg-2">{term}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      {model.forAgents && (
        <>
          {!!model.efforts?.length && (
            <div className="flex flex-wrap items-center justify-between gap-2 font-medium text-small">
              {t("modelPicker.effort")}
              {fixed ? (
                <span className="font-normal text-body">
                  {effortLabel(initial.effort)}
                </span>
              ) : (
                <select
                  aria-label={t("modelPicker.effort")}
                  className="h-8 min-w-32 rounded-lg border border-line-strong bg-window px-3 font-normal text-body"
                  value={effort ?? ""}
                  onFocus={onPin}
                  onChange={(event) =>
                    setEffort(
                      model.efforts?.find(
                        (level) => level === event.target.value,
                      ),
                    )
                  }
                >
                  <option value="">{effortLabel()}</option>
                  {model.efforts.map((level) => (
                    <option key={level} value={level}>
                      {effortLabel(level)}
                    </option>
                  ))}
                </select>
              )}
            </div>
          )}
          <ModelWarnings {...warnings} fresh={fresh} />
          {warning && (
            <p role="alert" className="text-small">
              {t(warning)}
            </p>
          )}
          <button
            type="button"
            className={`${primaryButton} justify-self-start`}
            disabled={saving || !!issue}
            onClick={() =>
              onApply(
                fixed
                  ? initial
                  : { modelId: model.id, ...(effort && { effort }) },
              )
            }
          >
            {saving && <Spinner />}
            {t(inherited ? "modelPicker.inherit" : "modelPicker.use")}
          </button>
        </>
      )}
    </div>
  );
}

// The closed control: the chosen model's marketed name with its size as marketed
// after it in quieter ink ("GPT-6.2 Sol · 1M", `windowLabel`), and its provider on a second line,
// which tells the same model through two providers apart. A model the host no longer offers shows
// by its ID, marked so, until another is chosen. The picker's trigger, so it takes the props the
// picker gives it.
export function ModelField({
  model,
  selection,
  alias,
  valueId,
  className = "",
  ...props
}: ComponentProps<"button"> & {
  model: Model | undefined;
  selection: ModelSelection;
  alias?: ModelAlias | undefined;
  /** The ID of the value's text, which the trigger's description names. */
  valueId: string;
}) {
  return (
    <button
      type="button"
      {...props}
      className={`${selectTrigger} text-start disabled:text-fg-2 ${className}`}
    >
      <span id={valueId} className="grid min-w-0 flex-1">
        {model ? (
          <>
            <span className="truncate text-body">
              {alias && `${alias.name} · `}
              {model.displayName}
              <span className="text-fg-2">
                {` · ${windowLabel(model.contextWindow)}`}
              </span>
            </span>
            <span className="truncate text-fg-2 text-small">
              {model.provider.name}
              {selection.effort && ` · ${effortLabel(selection.effort)}`}
            </span>
          </>
        ) : (
          <span className="truncate text-body">
            {t("settings.modelGone", { id: selection.modelId })}
          </span>
        )}
      </span>
      <ChevronDownIcon />
    </button>
  );
}
