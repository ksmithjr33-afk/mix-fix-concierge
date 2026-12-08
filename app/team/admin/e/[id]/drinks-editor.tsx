"use client";

// Add, remove, replace and reorder the drinks, on the Drinks card on Details
// and the Drinks block on the Shopping list tab (the same editor). Saves
// through /api/team/admin/event-edit like every Details edit, with the usual
// price choice when the list grows past what the event has ($50 each), and a
// required note when a warning applies (lib/team/admin-drinks.ts).
// Remove never asks for a replacement: the list can go down to no drinks.
// The Shopping list's Cocktail Recipes section uses this editor's "Add a drink"
// (trigger "add") and RemoveDrink below, next to each recipe's Edit recipe.

import { useState } from "react";
import { useRouter } from "next/navigation";
import { editInput, ListFieldset, money, priceChosen, PriceFieldset, type Mode, type Preview } from "./edit-price";

export interface DrinkChoice {
  key: string;
  name: string;
  group: string;
  ingredients: string;
  warn: string;
}

type Item =
  | { kind: "keep"; keep: number; name: string; recipe: string }
  | { kind: "menu"; key: string }
  | { kind: "custom"; name: string; ingredients: string };

const OVER_LIMIT = 3;

export default function DrinksEditor({
  sessionId,
  version,
  saved,
  choices,
  included,
  canAdd,
  note: blockNote = "",
  trigger = "edit",
  addLook = "link",
}: {
  sessionId: string;
  version: number;
  saved: { name: string; recipe: string; mocktail: boolean }[];
  choices: DrinkChoice[];
  included: number;
  canAdd: boolean; // false on Dive Bar, Beer and Wine
  note?: string; // why drinks cannot be changed here, when canAdd is false
  trigger?: "edit" | "add"; // "add": "Add a drink", opening with a new drink to pick
  addLook?: "link" | "button"; // a link on Cocktail Recipes, a button on the Details Drinks card
}) {
  const router = useRouter();
  const start = (): Item[] => saved.map((d, i) => ({ kind: "keep", keep: i, name: d.name, recipe: d.recipe }));
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<Item[]>(start);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [mode, setMode] = useState<Mode>("");
  const [manual, setManual] = useState("");
  const [sendList, setSendList] = useState(true);

  const choice = (key: string) => choices.find((c) => c.key === key);
  const warnings = [
    ...new Set(items.flatMap((it) => (it.kind === "menu" && choice(it.key)?.warn ? [choice(it.key)!.warn] : []))),
    ...(items.length > included + OVER_LIMIT ? [`More than ${OVER_LIMIT} drinks past the package count. That needs a note.`] : []),
  ];
  const extras = Math.max(0, items.length - Math.max(included, saved.length));
  const body = () => ({
    drinks: items.map((it) => (it.kind === "keep" ? { keep: it.keep } : it.kind === "menu" ? { key: it.key } : { name: it.name, ingredients: it.ingredients })),
    note,
  });
  const set = (i: number, it: Item) => setItems((l) => l.map((x, j) => (j === i ? it : x)));
  const move = (i: number, by: number) =>
    setItems((l) => {
      const j = i + by;
      if (j < 0 || j >= l.length) return l;
      const c = [...l];
      [c[i], c[j]] = [c[j], c[i]];
      return c;
    });
  const reset = () => {
    setItems(start());
    setNote("");
    setPreview(null);
    setMode("");
    setManual("");
    setError("");
  };

  const send = async (asPreview: boolean) => {
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/team/admin/event-edit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          asPreview
            ? { sessionId, changes: { signature_drinks: body() }, preview: true }
            : { sessionId, version, changes: { signature_drinks: body() }, price: { mode: preview?.priced ? mode : "keep", total: manual }, sendList }
        ),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? "Could not save.");
      if (asPreview) {
        setPreview(data.preview as Preview);
      } else {
        setDone(`Drinks saved.${data.held ? " The team has not been told yet." : ""}`);
        setOpen(false);
        setPreview(null);
        router.refresh();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save.");
    } finally {
      setBusy(false);
    }
  };

  if (!open) {
    return (
      <div className="flex flex-wrap items-center gap-2">
        {canAdd && trigger === "add" ? (
          <button
            type="button"
            onClick={() => { reset(); setItems([...start(), { kind: "menu", key: "" }]); setDone(""); setOpen(true); }}
            className={addLook === "button" ? "min-h-[44px] rounded-lg border-2 border-[#B5845A] px-4 py-2 text-sm font-semibold text-[#9A7049] hover:bg-[#EDE6DF]" : "min-h-[36px] font-sans text-[13px] text-[#9A7049] underline"}
            data-add-drink
          >
            Add a drink
          </button>
        ) : canAdd ? (
          <button type="button" onClick={() => { reset(); setDone(""); setOpen(true); }} className="inline-flex min-h-[44px] items-center rounded-lg border-2 border-[#B5845A] bg-white px-3 py-2 text-sm font-semibold text-[#9A7049] hover:bg-[#EDE6DF]" data-open-drinks-editor>
            Add or remove drinks
          </button>
        ) : (
          blockNote && <p className="text-xs text-[#6B5D52]">{blockNote}</p>
        )}
        {done && <p className="text-sm text-[#55684A]">{done}</p>}
      </div>
    );
  }

  const confirmReady = !preview?.priced || priceChosen(mode, manual, preview);
  return (
    <div className="mt-2 w-full basis-full space-y-3 rounded-xl border border-[#DDD5CC] bg-white px-3 py-3" data-drinks-editor>
      <p className="text-sm text-[#6B5D52]">
        {included} signature drinks are included. Each one past that is $50. Saved drinks keep their recipe.
      </p>
      <ol className="space-y-2">
        {items.map((it, i) => (
          <li key={i} className="rounded-lg border border-[#EDE6DF] px-2.5 py-2 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-sm font-medium text-[#2C2420]">
                Drink {i + 1}
                {i >= Math.max(included, saved.length) ? " (additional, $50)" : ""}
              </span>
              <span className="flex gap-1 text-sm">
                <button type="button" disabled={i === 0} onClick={() => move(i, -1)} className="min-h-[36px] px-2 text-[#9A7049] disabled:opacity-30" aria-label={`Move drink ${i + 1} up`}>
                  Up
                </button>
                <button type="button" disabled={i === items.length - 1} onClick={() => move(i, 1)} className="min-h-[36px] px-2 text-[#9A7049] disabled:opacity-30" aria-label={`Move drink ${i + 1} down`}>
                  Down
                </button>
                {it.kind === "keep" && (
                  <button type="button" onClick={() => set(i, { kind: "menu", key: "" })} className="min-h-[36px] px-2 text-[#9A7049] underline">
                    Replace
                  </button>
                )}
                <button type="button" onClick={() => setItems((l) => l.filter((_, j) => j !== i))} className="min-h-[36px] px-2 text-[#A0412D] underline">
                  Remove
                </button>
              </span>
            </div>
            {it.kind === "keep" ? (
              <p className="text-sm text-[#2C2420]">
                <span className="font-medium">{it.name}</span>
                {it.recipe && <span className="text-[#6B5D52]">: {it.recipe}</span>}
              </p>
            ) : it.kind === "menu" ? (
              <>
                <select className={editInput} value={it.key} onChange={(e) => (e.target.value === "custom" ? set(i, { kind: "custom", name: "", ingredients: "" }) : set(i, { kind: "menu", key: e.target.value }))}>
                  <option value="">Pick a drink</option>
                  {[...new Set(choices.map((c) => c.group))].map((g) => (
                    <optgroup key={g} label={g}>
                      {choices.filter((c) => c.group === g).map((c) => (
                        <option key={c.key} value={c.key}>
                          {c.name}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                  {!choices.every((c) => c.group.startsWith("Classics")) && <option value="custom">Custom drink with its recipe</option>}
                </select>
                {it.key && <p className="text-xs text-[#6B5D52]">{choice(it.key)?.ingredients}</p>}
              </>
            ) : (
              <>
                <input className={editInput} placeholder="Drink name" value={it.name} onChange={(e) => set(i, { ...it, name: e.target.value })} />
                <textarea className={editInput} rows={3} placeholder={"One ingredient per line, with amounts:\n2 oz vodka\n0.5 oz lime juice\nTop with ginger beer"} value={it.ingredients} onChange={(e) => set(i, { ...it, ingredients: e.target.value })} />
              </>
            )}
          </li>
        ))}
      </ol>
      <button type="button" onClick={() => setItems((l) => [...l, { kind: "menu", key: "" }])} className="rounded-lg border-2 border-[#B5845A] px-4 py-2 text-sm font-medium text-[#9A7049]">
        Add a drink
      </button>
      {warnings.length > 0 && (
        <div className="space-y-1 rounded-lg border border-[#E3C9A0] bg-[#FFF8EC] px-3 py-2">
          {warnings.map((w) => (
            <p key={w} className="text-sm text-[#2C2420]">{w}</p>
          ))}
          <textarea className={editInput} rows={2} placeholder="Note (required): why, and what was agreed" value={note} onChange={(e) => setNote(e.target.value)} aria-label="Note" />
        </div>
      )}
      {extras > 0 && !preview && <p className="text-sm text-[#2C2420]">{extras} additional {extras === 1 ? "drink" : "drinks"}: {money(extras * 50)} at the standard price. You pick the price on the next step.</p>}
      {preview && (
        <div className="space-y-2">
          {preview.priced && <PriceFieldset mode={mode} setMode={setMode} manual={manual} setManual={setManual} preview={preview} previewError="" />}
          {preview.listChanges && <ListFieldset preview={preview} sendList={sendList} setSendList={setSendList} />}
          {!preview.priced && <p className="text-sm text-[#6B5D52]">No price change.</p>}
        </div>
      )}
      {error && <p className="text-sm text-[#A0412D]">{error}</p>}
      <div className="flex gap-2">
        {preview ? (
          <button type="button" disabled={busy || !confirmReady} onClick={() => send(false)} className="rounded-lg bg-[#B5845A] px-4 py-2 text-sm font-medium text-white disabled:opacity-40">
            {busy ? "Saving..." : "Save drinks"}
          </button>
        ) : (
          <button type="button" disabled={busy || items.some((it) => it.kind === "menu" && !it.key) || (warnings.length > 0 && !note.trim())} onClick={() => send(true)} className="rounded-lg bg-[#B5845A] px-4 py-2 text-sm font-medium text-white disabled:opacity-40">
            {busy ? "Checking..." : "Next"}
          </button>
        )}
        <button type="button" onClick={() => { reset(); setOpen(false); }} className="text-sm text-[#6B5D52] underline">
          Cancel
        </button>
      </div>
    </div>
  );
}

/**
 * "Remove" next to a drink's Edit recipe on the Shopping list: one confirm, no
 * replacement, down to no drinks. Saves the same way as the drinks editor (the
 * other drinks kept as they are), so the shopping list, the client's list and
 * the bartender recipes recalculate. Dive Bar needs a note (its set menu).
 */
export function RemoveDrink({ sessionId, version, index, count, name, needsNote }: { sessionId: string; version: number; index: number; count: number; name: string; needsNote: boolean }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [sendList, setSendList] = useState(true);
  const drinks = Array.from({ length: count }, (_, i) => i).filter((i) => i !== index).map((keep) => ({ keep }));

  const post = async (body: Record<string, unknown>) => {
    const res = await fetch("/api/team/admin/event-edit", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sessionId, ...body }) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error ?? "Could not remove.");
    return data;
  };
  const start = async () => {
    setOpen(true);
    setError("");
    setPreview(null);
    try {
      // What the removal changes on the client's list. The note is only checked here, never saved.
      const data = await post({ changes: { signature_drinks: { drinks, note: needsNote ? "preview" : "" } }, preview: true });
      setPreview(data.preview as Preview);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not remove.");
    }
  };
  const remove = async () => {
    setBusy(true);
    setError("");
    try {
      await post({ version, changes: { signature_drinks: { drinks, note } }, price: { mode: "keep", total: "" }, sendList });
      setOpen(false);
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not remove.");
    } finally {
      setBusy(false);
    }
  };

  if (!open) {
    return (
      <button type="button" onClick={start} className="ml-2 font-sans text-[12px] text-[#A0412D] hover:underline print:hidden" data-remove-drink aria-label={`Remove ${name}`}>
        Remove
      </button>
    );
  }
  return (
    <div className="my-2 w-full basis-full space-y-2 rounded-lg border border-[#C9C9C9] bg-[#FAFAFA] p-3 font-sans text-[14px] print:hidden" data-remove-confirm>
      <p className="font-medium text-[#2C2420]">Remove {name} from this event?</p>
      {needsNote && (
        <div className="space-y-1 rounded-lg border border-[#E3C9A0] bg-[#FFF8EC] px-3 py-2">
          <p className="text-sm text-[#2C2420]">Dive Bar has a set menu. Changing its drinks needs a note.</p>
          <textarea className={editInput} rows={2} placeholder="Note (required): why, and what was agreed" value={note} onChange={(e) => setNote(e.target.value)} aria-label="Note" />
        </div>
      )}
      {preview?.listChanges && <ListFieldset preview={preview} sendList={sendList} setSendList={setSendList} />}
      {error && <p className="text-sm text-[#A0412D]">{error}</p>}
      <div className="flex gap-3">
        <button type="button" disabled={busy || (needsNote && !note.trim())} onClick={remove} className="rounded-md bg-[#A0412D] px-3 py-1.5 text-white disabled:opacity-40">
          {busy ? "Removing..." : "Remove"}
        </button>
        <button type="button" disabled={busy} onClick={() => setOpen(false)} className="underline">
          Cancel
        </button>
      </div>
    </div>
  );
}
