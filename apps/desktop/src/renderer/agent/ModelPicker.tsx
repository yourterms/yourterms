import * as Popover from "@radix-ui/react-popover";
import type { Model } from "@yourterms/protocol";
import {
  type ComponentProps,
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useId,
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
} from "../icons.tsx";
import { searchField, selectTrigger } from "../look.ts";
import { menuPadding } from "../menu.ts";
import { t } from "../messages.ts";
import {
  folded,
  MAX_ROWS,
  PAGE,
  pickable,
  providerSections,
  SHORTLIST,
  searchModels,
} from "./models.ts";

/**
 * A row of the list: a model, "N more models" (`more`), Show fewer (`fewer`), or, past the most a
 * list shows, how many more the search can narrow to (`cap`).
 */
type Option =
  | { kind: "model"; key: string; model: Model }
  | {
      kind: "more" | "fewer" | "cap";
      key: string;
      list: string;
      count: number;
    };

type Group = { provider: Model["provider"] | null; options: Option[] };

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
// searches, the arrow keys move, Enter picks (or unfolds "N more models") and Escape closes; a pick
// closes it and calls `onChange`. `note` heads it, such as which agents a pick saves for. With
// `onManage`, its foot has Manage models…, which opens the Models page; with `boundary`, it stays
// inside that element, such as the dialog it opens from.
export function ModelPicker({
  value,
  kept = value,
  models,
  onChange,
  onManage,
  boundary,
  note,
  children,
}: {
  value: string | null;
  kept?: string | null;
  models: Model[];
  onChange: (modelId: string) => void;
  onManage?: () => void;
  boundary?: Element | null;
  note?: ReactNode;
  /** The trigger: a button, which the picker anchors to. */
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>{children}</Popover.Trigger>
      <Popover.Portal>
        {/* Mounted only while open, so each opening starts with an empty search. */}
        <PickerContent
          value={value}
          offered={pickable(models, kept)}
          boundary={boundary}
          note={note}
          onPick={(modelId) => {
            setOpen(false);
            onChange(modelId);
          }}
          onManage={
            onManage &&
            (() => {
              setOpen(false);
              onManage();
            })
          }
        />
      </Popover.Portal>
    </Popover.Root>
  );
}

function PickerContent({
  value,
  offered,
  boundary,
  note,
  onPick,
  onManage,
}: {
  value: string | null;
  offered: Model[];
  boundary: Element | null | undefined;
  note: ReactNode;
  onPick: (modelId: string) => void;
  onManage: (() => void) | undefined;
}) {
  const [query, setQuery] = useState("");
  // How many rows each list shows: a provider's section by its ID, the search's results by SEARCH.
  const [limits, setLimits] = useState<Record<string, number>>({});
  const [active, setActive] = useState(`m:${value}`);
  // The model the details show while a fold's row is highlighted: the last one highlighted.
  const [described, setDescribed] = useState<string | null>(value);
  // Manage models… takes focus to the Models page, so closing does not put it back on the trigger.
  const managing = useRef(false);
  const field = useRef<HTMLInputElement>(null);
  const list = useId();

  // A list's rows up to its limit, then "N more models" (past `MAX_ROWS`, a row saying the search
  // narrows them), and Show fewer once it shows more than at first.
  function listOptions(key: string, all: Model[], initial: number): Option[] {
    const limit = limits[key] ?? initial;
    const { rows, more } = folded(all, value, limit);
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
  const options = groups.flatMap((group) => group.options);
  const current = options.find(({ key }) => key === active) ?? options[0];
  const index = current === undefined ? -1 : options.indexOf(current);
  const details =
    current === undefined
      ? undefined
      : current.kind === "model"
        ? current.model
        : offered.find(({ id }) => id === described);
  const idOf = (option: Option) => `${list}-${options.indexOf(option)}`;

  function highlight(option: Option) {
    setActive(option.key);
    if (option.kind === "model") setDescribed(option.model.id);
  }

  function choose(option: Option) {
    if (option.kind === "model") {
      if (option.model.forAgents) onPick(option.model.id);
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
      options.flatMap((each) => (each.kind === "model" ? [each.model.id] : [])),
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
      choose(current);
    }
  }

  // The highlighted row stays in view as the arrow keys move.
  const currentId = current && idOf(current);
  useEffect(() => {
    if (currentId)
      document.getElementById(currentId)?.scrollIntoView({ block: "nearest" });
  }, [currentId]);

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
          onMouseMove={() => highlight(option)}
          className={`${className} text-fg-2`}
        >
          <span className="size-4 flex-none" />
          <span className="min-w-0 flex-1 truncate">{foldLabel(option)}</span>
          {option.kind === "fewer" && <ChevronUpIcon />}
          {option.kind === "more" && <ChevronIcon />}
        </div>
      );
    const { model } = option;
    const size = windowLabel(model.contextWindow);
    return (
      // biome-ignore lint/a11y/useKeyWithClickEvents: the keys reach an option through the field (aria-activedescendant)
      <div
        key={option.key}
        id={idOf(option)}
        role="option"
        tabIndex={-1}
        aria-selected={selected}
        aria-checked={model.id === value}
        aria-disabled={!model.forAgents}
        aria-label={t("modelPicker.option", {
          name: model.displayName,
          size,
          provider: model.provider.name,
        })}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => choose(option)}
        onMouseMove={() => highlight(option)}
        className={`${className} aria-disabled:text-fg-3`}
      >
        <span className="grid size-4 flex-none place-items-center">
          {model.id === value && <CheckIcon />}
        </span>
        <span className="min-w-0 flex-1 truncate">
          {model.displayName}
          {searching && (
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

  return (
    <Popover.Content
      align="start"
      sideOffset={4}
      collisionPadding={boundary ? 16 : menuPadding}
      collisionBoundary={boundary}
      aria-label={t("modelPicker.title")}
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        field.current?.focus();
      }}
      onCloseAutoFocus={(event) => managing.current && event.preventDefault()}
      className="z-50 flex h-[min(440px,var(--radix-popover-content-available-height))] w-[min(600px,var(--radix-popover-content-available-width))] flex-col overflow-auto rounded-xl border border-line-strong bg-card text-fg shadow-lg outline-none data-[state=open]:animate-fade-in"
    >
      {note && (
        <div className="flex-none border-line border-b bg-sunk px-3 py-2 text-fg-2 text-small">
          {note}
        </div>
      )}
      <div className="flex min-h-32 flex-1 max-[600px]:min-h-64 max-[600px]:flex-col">
        <div className="flex w-[320px] min-w-0 flex-none flex-col border-line border-e max-[600px]:h-1/2 max-[600px]:w-full max-[600px]:border-e-0 max-[600px]:border-b">
          <div className="relative mx-2 mt-2 flex-none">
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
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={onKeyDown}
              className={searchField}
            />
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto p-2">
            <div id={list} role="listbox" aria-label={t("modelPicker.title")}>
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
        </div>
        <div className="min-w-0 flex-1 overflow-y-auto p-4">
          {details && <Details model={details} />}
        </div>
      </div>
      {onManage && (
        <div className="flex-none border-line border-t p-1.5">
          <button
            type="button"
            onClick={() => {
              managing.current = true;
              onManage();
            }}
            className="control flex h-8 w-full items-center rounded-row px-3 text-start text-body hover:bg-hover"
          >
            {t("modelPicker.manage")}
          </button>
        </div>
      )}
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

// The details pane: the highlighted model's marketed name and provider, then what the host knows
// of it, as far as `model/list` carries it: its context as marketed, what it reads, and its
// retirement day once announced; for a model whose route refuses an agent's requests (GPT-6.2 Sol
// on OpenAI's own API), why it cannot be picked. Prices, where it runs and what is kept wait on the
// provider setups.
function Details({ model }: { model: Model }) {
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
    <div aria-live="polite" className="grid gap-3">
      <div className="grid gap-0.5">
        <h3 className="font-semibold text-h3">{model.displayName}</h3>
        <p className="text-fg-2">{model.provider.name}</p>
      </div>
      {!model.forAgents && <p>{t("modelPicker.notForAgentsWhy")}</p>}
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-ui">
        {facts.map(([term, value]) => (
          <div key={term} className="contents">
            <dt className="text-fg-2">{term}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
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
  value,
  valueId,
  className = "",
  ...props
}: ComponentProps<"button"> & {
  model: Model | undefined;
  value: string;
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
              {model.displayName}
              <span className="text-fg-2">
                {` · ${windowLabel(model.contextWindow)}`}
              </span>
            </span>
            <span className="truncate text-fg-2 text-small">
              {model.provider.name}
            </span>
          </>
        ) : (
          <span className="truncate text-body">
            {t("settings.modelGone", { id: value })}
          </span>
        )}
      </span>
      <ChevronDownIcon />
    </button>
  );
}
