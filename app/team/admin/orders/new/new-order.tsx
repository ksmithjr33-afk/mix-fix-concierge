"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { putToSignedUrl } from "../../../put-upload";

// Picks the files (several photos for a long receipt, screenshots, a PDF) or
// pasted email text, uploads each straight to the private bucket, then asks
// the server to read the order. Opens the review page either way: if reading
// fails, the lines can be typed in there.

const card = "rounded-2xl border border-[#DDD5CC] bg-white px-4 py-3";
const MAX_SIDE = 2400; // receipts need small print to stay readable
const QUALITY = 0.85;

async function shrink(file: File): Promise<Blob> {
  if (file.type === "application/pdf") return file;
  try {
    const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
    const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext("2d")?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", QUALITY));
    if (blob && blob.size > 0) return blob;
  } catch {
    // fall through to the original file
  }
  return file;
}

async function post(body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await fetch("/api/team/admin/orders", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(String(data.error ?? "Could not save. Try again."));
  return data;
}

/** With orderId, adds files to that order and reads it again (from the review page). */
export default function NewOrder({ eventId, orderId = null }: { eventId: string | null; orderId?: string | null }) {
  const router = useRouter();
  const [files, setFiles] = useState<File[]>([]);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");

  async function go() {
    setError("");
    if (!files.length && text.trim().length < 10) return setError("Add a photo, a PDF, or paste the order text.");
    let id = orderId ?? "";
    try {
      setBusy("Starting");
      if (!id) id = String((await post({ action: "create", eventId })).id);
      for (let i = 0; i < files.length; i++) {
        setBusy(`Uploading ${i + 1} of ${files.length}`);
        const blob = await shrink(files[i]);
        const type = blob.type || files[i].type;
        const start = await post({ action: "startFile", orderId: id, type, size: blob.size });
        await putToSignedUrl(String(start.uploadUrl), blob);
        await post({ action: "doneFile", orderId: id, fileId: start.fileId });
      }
      if (text.trim()) {
        setBusy("Saving the text");
        await post({ action: "pasteText", orderId: id, text });
      }
      setBusy("Reading the receipt. This can take up to a minute.");
      await post({ action: "read", orderId: id });
      if (orderId) {
        setBusy("");
        setFiles([]);
        setText("");
        router.refresh();
      } else router.push(`/team/admin/orders/${id}`);
    } catch (e) {
      setBusy("");
      setError(e instanceof Error ? e.message : "Something went wrong. Try again.");
      if (id && !orderId) router.push(`/team/admin/orders/${id}`);
      else router.refresh();
    }
  }

  return (
    <section className={`${card} space-y-3`}>
      <label className="block text-[15px] font-semibold text-[#2C2420]">
        Photos, screenshots, or a PDF
        <input
          type="file"
          multiple
          accept="image/jpeg,image/png,image/webp,image/heic,image/heif,application/pdf"
          disabled={!!busy}
          onChange={(e) => setFiles((f) => [...f, ...Array.from(e.target.files ?? [])].slice(0, 12))}
          className="mt-1 block w-full text-sm"
        />
      </label>
      {files.length > 0 && (
        <ul className="text-sm text-[#2C2420] space-y-1">
          {files.map((f, i) => (
            <li key={`${f.name}-${i}`} className="flex items-center justify-between gap-2">
              <span className="truncate">{f.name || `File ${i + 1}`}</span>
              <button type="button" disabled={!!busy} className="text-[#9A3412] underline" onClick={() => setFiles((x) => x.filter((_, j) => j !== i))}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      <p className="text-xs text-[#6B5D52]">A long receipt can take several photos. Add them in order, top to bottom.</p>
      <label className="block text-[15px] font-semibold text-[#2C2420]">
        Or paste the order email
        <textarea value={text} onChange={(e) => setText(e.target.value)} disabled={!!busy} rows={6} className="mt-1 block w-full rounded-lg border border-[#DDD5CC] px-2 py-2 text-[16px]" placeholder="Paste the order confirmation text here" />
      </label>
      {error && <p className="text-sm text-[#9A3412]" role="alert">{error}</p>}
      <button type="button" disabled={!!busy} onClick={go} className="rounded-lg bg-[#2C2420] px-4 py-2 text-[15px] font-semibold text-white disabled:opacity-60">
        {busy || (orderId ? "Add and read again" : "Read receipt")}
      </button>
    </section>
  );
}
