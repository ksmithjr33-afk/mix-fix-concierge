// Drinks on the manager view: add, remove, replace and reorder, through the
// admin edit path (a version, who and when, no six day cutoff, the "changes not
// sent to the team" bar, nothing to the client). The picker is the same menu as
// Add event (lib/menu-catalog.ts). Going past the drinks the event has is $50
// each (the extra drink price the client's own "yes" uses), with the admin's
// usual price choice on the confirm step.
//
// Hard refusals, as the code already refuses them:
//   the new Bartender Only is the classics only (no craft drink, no custom drink),
//   Bartender Only is not for weddings (lib/team/admin-edit-db.ts),
//   Beer and Wine has no signature drinks,
//   no mocktail recipe is ever written (a mocktail is the "options coming" spot).
// Warnings that need a note (saved as a team note):
//   any change to a Dive Bar event's drinks (the set menu): set menu drinks can
//   come off, and drinks from the classics or the craft menu, or a custom drink
//   with its recipe, can go on. The
//   event is marked dive_drinks_by_hand, so nothing puts the set menu back.
//   Clients still cannot change Dive Bar drinks (lib/event-diff.ts),
//   a classic on Essentials (the specialty menu only),
//   a mocktail on a package without mocktails,
//   more than 3 drinks past the package count.
// Admins and managers only. Pure, no database.

import { drinkLimits, drinksFor, classicDrinks, craftDrinks, menuPool, allowsMocktails, type ModelOpt } from "@/lib/menu-catalog";
import { followupDrink, isMocktail, isMocktailFollowup, MOCKTAIL_FOLLOWUP_NAME } from "@/lib/mocktail-menu";
import { packageDrinkCount } from "@/lib/event-diff";
import { ACCEPT_EXTRA_DRINKS } from "@/lib/team-notes";
import { DIVE_BY_HAND_FIELD } from "@/lib/dive-menu";

export const DRINKS_FIELD = "signature_drinks";
export const MOCKTAIL_KEY = "mocktail:followup";
export const EXTRA_DRINK_LIMIT = 3;

/** One drink as the editor sends it: a saved drink by its place, a menu pick, the mocktail spot, or a custom drink. */
export interface DrinkInput {
  keep?: number;
  key?: string;
  name?: string;
  ingredients?: string | string[];
  is_mocktail?: boolean;
}

export interface DrinksInput {
  drinks: DrinkInput[];
  note?: string;
}

export type CleanDrinks =
  | { ok: true; partial: Record<string, unknown>; warnings: string[]; extras: number; note: string }
  | { ok: false; error: string; warnings?: string[] };

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const lines = (v: unknown): string[] =>
  (Array.isArray(v) ? v.map(String) : String(v ?? "").split(/\n|,(?![^(]*\))/)).map((s) => s.trim()).filter(Boolean);

/** The drink list the editor opens with: each saved drink, as it is. */
export function drinkRows(saved: unknown): { name: string; recipe: string; mocktail: boolean }[] {
  return (Array.isArray(saved) ? saved : []).map((d) => {
    const x = (d ?? {}) as Record<string, unknown>;
    return { name: str(x.name) || str(x.menu_name) || "Drink", recipe: lines(x.ingredients).join(", "), mocktail: isMocktail(d) || isMocktailFollowup(d) };
  });
}

/** The drinks an admin can put on a Dive Bar event by hand: the craft menu and the classics. */
const diveByHandDrinks = () => [...craftDrinks(), ...classicDrinks()];

/** The choices for the picker: the package's menu, plus the classics on Essentials (a warning), plus the mocktail spot. Dive Bar: the craft menu and the classics, each a warning. */
export function drinkChoices(pkg: unknown, opt: ModelOpt = {}): { key: string; name: string; group: string; ingredients: string; warn: string }[] {
  const pool = menuPool(pkg, opt);
  if (pool === "set") return diveByHandDrinks().map((d) => ({ key: d.key, name: d.name, group: d.group, ingredients: d.ingredients.join(", "), warn: DIVE_SET_MENU_CHANGE }));
  const out = drinksFor(pkg, opt).map((d) => ({ key: d.key, name: d.name, group: d.group, ingredients: d.ingredients.join(", "), warn: "" }));
  if (pool === "craft") for (const d of classicDrinks()) out.push({ key: d.key, name: d.name, group: d.group, ingredients: d.ingredients.join(", "), warn: CLASSIC_ON_ESSENTIALS });
  if (pool === "craft" || pool === "craft_classics") {
    out.push({ key: MOCKTAIL_KEY, name: MOCKTAIL_FOLLOWUP_NAME, group: "Mocktail", ingredients: "Our team sends mocktail options. No recipe is made.", warn: allowsMocktails(pkg, opt) ? "" : MOCKTAIL_NOT_INCLUDED });
  }
  return out;
}

export const CLASSIC_ON_ESSENTIALS = "Essentials is the specialty menu only. A classic needs a note.";
export const MOCKTAIL_NOT_INCLUDED = "This package does not include mocktails. A mocktail needs a note.";
export const OVER_EXTRA_LIMIT = `More than ${EXTRA_DRINK_LIMIT} drinks past the package count. That needs a note.`;
export const NOTE_NEEDED = "Add a note saying why, then save again.";
export const DIVE_SET_MENU_CHANGE = "Dive Bar has a set menu. Changing its drinks needs a note.";
export const DIVE_ONLY_MENU = "On Dive Bar, add a classic, a craft menu drink, or a custom drink with its recipe.";

/**
 * The drinks the admin saved, checked. Saved drinks (keep) stay exactly as they
 * are, recipe edits and all. Returns the partial for the update path, with
 * extra_drinks_accepted when the list grows past what the event has, so the
 * engine prices each new one at $50.
 */
export function cleanAdminDrinks(raw: unknown, pkg: unknown, opt: ModelOpt, saved: unknown): CleanDrinks {
  const input = (raw && typeof raw === "object" ? raw : {}) as DrinksInput;
  const list = Array.isArray(input.drinks) ? input.drinks : null;
  if (!list) return { ok: false, error: "Nothing to save." };
  const pool = menuPool(pkg, opt);
  if (pool === "none") return { ok: false, error: "Beer and Wine has no signature drinks." };
  const current = Array.isArray(saved) ? (saved as unknown[]) : [];
  const catalog = new Map([...craftDrinks(), ...classicDrinks()].map((d) => [d.key, d]));
  const dive = pool === "set";
  const allowed = new Set((dive ? diveByHandDrinks() : drinksFor(pkg, opt)).map((d) => d.key));
  const warnings = new Set<string>();
  if (dive) warnings.add(DIVE_SET_MENU_CHANGE);
  const out: unknown[] = [];

  for (const d of list) {
    if (typeof d?.keep === "number") {
      const was = current[d.keep];
      if (was === undefined) return { ok: false, error: "That drink is no longer on the event. Reload and try again." };
      out.push(was);
      continue;
    }
    const key = str(d?.key);
    if (key === MOCKTAIL_KEY) {
      if (dive) return { ok: false, error: DIVE_ONLY_MENU };
      if (pool === "classics") return { ok: false, error: "Bartender Only covers the classics only: no mocktails." };
      if (!allowsMocktails(pkg, opt)) warnings.add(MOCKTAIL_NOT_INCLUDED);
      out.push(followupDrink());
      continue;
    }
    if (key) {
      const m = catalog.get(key);
      if (!m) return { ok: false, error: `${key.replace(/^\w+:/, "")} is not on our menu.` };
      if (!allowed.has(key)) {
        // Only a classic on Essentials is a warning; anything else off the package's menu is refused.
        if (pool === "craft" && key.startsWith("classic:")) warnings.add(CLASSIC_ON_ESSENTIALS);
        else return { ok: false, error: pool === "classics" ? `Bartender Only covers the classics only. ${m.name} is not a classic.` : `${m.name} is not on the ${String(pkg)} menu.` };
      }
      out.push({ name: m.name, base_spirit: m.base_spirit, ingredients: m.ingredients, garnish: m.garnish, description: m.description, is_mocktail: false, is_custom: false });
      continue;
    }
    // A custom drink with its exact recipe (on Dive Bar too, under the note warning above).
    if (pool === "classics") return { ok: false, error: "Bartender Only covers the classics only: no custom drinks." };
    if (d?.is_mocktail) return { ok: false, error: `No mocktail recipes: pick "${MOCKTAIL_FOLLOWUP_NAME}" and our team sends options.` };
    const name = str(d?.name);
    const ingredients = lines(d?.ingredients);
    if (!name) return { ok: false, error: "Give each custom drink a name." };
    if (ingredients.length === 0) return { ok: false, error: `Add the ingredients for ${name}.` };
    out.push({ name, base_spirit: (ingredients[0] ?? "").replace(/^[\d.]+\s*oz\s*/i, "").toLowerCase(), ingredients, garnish: "", is_mocktail: false, is_custom: true });
  }

  const included = packageDrinkCount(pkg);
  if (out.length > included + EXTRA_DRINK_LIMIT && drinkLimits(pkg, opt).max > 0) warnings.add(OVER_EXTRA_LIMIT);
  const note = str(input.note).slice(0, 500);
  const w = [...warnings];
  if (w.length > 0 && !note) return { ok: false, error: `${w.join(" ")} ${NOTE_NEEDED}`, warnings: w };
  const extras = Math.max(0, out.length - Math.max(included, current.length));
  const partial: Record<string, unknown> = { [DRINKS_FIELD]: out };
  if (extras > 0) partial[ACCEPT_EXTRA_DRINKS] = true;
  if (dive) partial[DIVE_BY_HAND_FIELD] = true;
  return { ok: true, partial, warnings: w, extras, note };
}
