// Reading an order receipt with Claude. Server only.
//
// One request per order with every file (photos and screenshots as images,
// PDFs as documents, pasted email text as text) and the product list, so the
// model can suggest which product each line is. The answer comes back as JSON
// in a fixed shape (structured outputs) and is then checked in code by
// cleanRead (supply-orders.ts): unreadable lines get a blank price, card
// numbers lose all but the last four, discounts turn negative. The adding up,
// the "Needs a look" flag and the duplicate check are code, never the model.
// The API key comes from the environment (ANTHROPIC_API_KEY), never the code.

import Anthropic from "@anthropic-ai/sdk";
import type { Product } from "@/lib/team/supply-orders";

export const ORDER_READ_MODEL = "claude-sonnet-5-5";

export interface ReadFile {
  type: string; // image/jpeg, image/png, image/webp, application/pdf, text/plain
  data: Buffer;
}

const nullable = (type: "number" | "string" | "boolean") => ({ anyOf: [{ type }, { type: "null" }] });

const LINE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["text", "readable", "kind", "brand", "size", "quantity", "unit_price", "line_total", "applies_to_previous", "order_wide", "product_id"],
  properties: {
    text: { type: "string", description: "The item name exactly as written on the receipt. Empty if it cannot be read." },
    readable: { type: "boolean", description: "False when the name or the line total cannot be read with certainty." },
    kind: { type: "string", enum: ["item", "discount", "return"] },
    brand: { type: "string", description: "Brand if printed, else empty." },
    size: { type: "string", description: "Size if printed (750 ml, 1.75 L, 32 oz, 12 ct), else empty." },
    quantity: nullable("number"),
    unit_price: nullable("number"),
    line_total: { ...nullable("number"), description: "The amount printed for this line, positive. Null if it cannot be read." },
    applies_to_previous: { type: "boolean", description: "A discount or coupon printed right under the item it lowers." },
    order_wide: { type: "boolean", description: "A discount or coupon for the whole order." },
    product_id: { ...nullable("string"), description: "The id from the product list this line most likely is, or null if none fits." },
  },
} as const;

export const ORDER_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["store", "date", "payment", "subtotal", "tax", "fees", "total", "lines"],
  properties: {
    store: { type: "string" },
    date: { ...nullable("string"), description: "Order date as YYYY-MM-DD, or null." },
    payment: { type: "string", description: "Card type and last four digits only, like 'Visa 1234'. Empty if not shown. Never more than four digits of a card number." },
    subtotal: nullable("number"),
    tax: nullable("number"),
    fees: {
      type: "object",
      additionalProperties: false,
      required: ["delivery", "tip", "bag", "other"],
      properties: { delivery: nullable("number"), tip: nullable("number"), bag: nullable("number"), other: nullable("number") },
    },
    total: nullable("number"),
    lines: { type: "array", items: LINE_SCHEMA },
  },
} as const;

const INSTRUCTIONS = `You read supply order receipts and order confirmations for a mobile bar company. The files are one order; several photos may be parts of one long receipt, so do not repeat lines that appear on two overlapping photos.

Return every purchased line in order. Rules:
- Copy each item name exactly as written, abbreviations included. Do not expand or correct it.
- Never guess. If a line's name or amount cannot be read with certainty, set readable to false and leave line_total null. A person will fill it in.
- line_total is the amount printed for the line, as a positive number. Use kind "discount" for discounts, coupons and instant savings, and kind "return" for returns or refunds.
- Set applies_to_previous to true for a discount printed under the item it lowers; set order_wide to true for a discount on the whole order.
- Tax goes in tax. Delivery, service, tip, and bag fees go in fees, not in lines. Anything else charged on top goes in fees.other.
- payment: card type and the last four digits only. Never write more than four digits of any card number.
- product_id: pick the product from the list below only when you are confident it is the same item; otherwise null.
- Use null for any amount that is not shown.`;

function productList(products: Product[]): string {
  if (!products.length) return "Product list: (empty)";
  return `Product list (id: name | brand | size | store):\n${products
    .slice(0, 400)
    .map((p) => `${p.id}: ${p.name}${p.aliases.length ? ` (also: ${p.aliases.slice(0, 3).join(", ")})` : ""} | ${p.brand} | ${p.size} | ${p.store}`)
    .join("\n")}`;
}

/** What the model read, as parsed JSON (checked afterwards by cleanRead). Throws on an API failure or a refusal. */
export async function readWithClaude(files: ReadFile[], products: Product[]): Promise<unknown> {
  const client = new Anthropic({ timeout: 55_000, maxRetries: 1 });
  const content: Anthropic.ContentBlockParam[] = [];
  for (const f of files) {
    if (f.type === "application/pdf") content.push({ type: "document", source: { type: "base64", media_type: "application/pdf", data: f.data.toString("base64") } });
    else if (f.type === "text/plain") content.push({ type: "text", text: `Order confirmation text:\n${f.data.toString("utf8")}` });
    else content.push({ type: "image", source: { type: "base64", media_type: f.type as "image/jpeg" | "image/png" | "image/webp", data: f.data.toString("base64") } });
  }
  content.push({ type: "text", text: productList(products) });
  content.push({ type: "text", text: "Read this order." });
  const res = await client.messages.create({
    model: ORDER_READ_MODEL,
    max_tokens: 16000,
    system: INSTRUCTIONS,
    output_config: { effort: "medium", format: { type: "json_schema", schema: ORDER_SCHEMA as unknown as Record<string, unknown> } },
    messages: [{ role: "user", content }],
  });
  if (res.stop_reason === "refusal") throw new Error("The reader declined this file.");
  if (res.stop_reason === "max_tokens") throw new Error("The receipt was too long to read in one go. Split it into two orders.");
  const text = res.content.map((b) => (b.type === "text" ? b.text : "")).join("");
  return JSON.parse(text);
}
