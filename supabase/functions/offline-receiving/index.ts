/*===========================================================
  OFFLINE RECEIVING — backend for the LWH Offline Receiving PWA (v2.1.0)
  The phone saves everything on the device first and calls this when it has signal.

  POST JSON { action, token?, ... }
    login   { emp_id, pin }          Toolkit sign-in (same employee ID + PTO PIN) -> { ok, token, name, emp_id }
    guest_login { name, code }       ArcBest / temporary crew: crew code from rcv_settings.guest_code, open until guest_until
    me / logout
    setup                            -> { ok, items, vins (already received), appts (inbound dock appointments), ships, email_to }
    sync    { load, lines }          save the load + its full set of lines -> { ok, warnings, status, email_status }
    photo   { load_id, photo:{ id, kind, mime, taken_at, data(base64) } }   idempotent upload to bucket "receiving"
    email   { load_id, lines, photos } once the load is closed and every photo + the PDF packet is uploaded:
                                     sends the office email through the Apps Script relay (rcv_settings)
  verify_jwt = false: sign-in is checked here with the Toolkit session (whm_session_emp).
===========================================================*/
import { createClient } from "npm:@supabase/supabase-js@2.45.4";
import { encodeBase64, decodeBase64 } from "jsr:@std/encoding@1/base64";

const ALLOWED = [
  "https://nbr1hawgfan.github.io",
  "https://receiving.logisticswarehouse.net",
  "http://localhost:8766",
  "http://localhost:8080",
];
const BUCKET = "receiving";
const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });

function cors(origin: string | null) {
  return {
    "Access-Control-Allow-Origin": origin && ALLOWED.includes(origin) ? origin : ALLOWED[0],
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "content-type, apikey, authorization",
    "Vary": "Origin",
  };
}
const json = (b: unknown, o: string | null) =>
  new Response(JSON.stringify(b), { status: 200, headers: { ...cors(o), "Content-Type": "application/json", "Cache-Control": "no-store" } });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KINDS = ["BOL", "Load", "Damage", "Label", "Packet"];
const str = (v: unknown, n = 200) => String(v ?? "").slice(0, n);

async function rpc(fn: string, args: Record<string, unknown>) {
  const { data, error } = await db.rpc(fn, args);
  if (error) throw error;
  return data;
}

type Me = { emp_id: number; name: string; guest?: boolean };
async function sha(t: string) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function who(token: string): Promise<Me | null> {
  if (token.length < 20) return null;
  if (token.startsWith("g_")) {   // ArcBest / guest crew sign-in (crew code + name), only while rcv_settings.guest_until has not passed
    const { data: g } = await db.from("rcv_guest_sessions").select("name, expires_at").eq("token_hash", await sha(token)).maybeSingle();
    if (!g || Date.parse(g.expires_at) < Date.now()) return null;
    const { data: s } = await db.from("rcv_settings").select("guest_until").eq("id", 1).maybeSingle();
    if (!s?.guest_until || new Date(s.guest_until + "T23:59:59-06:00").getTime() < Date.now()) return null;
    return { emp_id: 0, name: g.name, guest: true };
  }
  const emp = await rpc("whm_session_emp", { p_token: token });
  if (!emp) return null;
  const { data } = await db.from("emp_employees").select("emp_id, full_name, first_name").eq("emp_id", emp).maybeSingle();
  return { emp_id: Number(emp), name: (data?.full_name || data?.first_name || ("Employee " + emp)) as string };
}

// Keep a phone that is in daily use signed in (Toolkit sessions last 30 days).
async function touch(token: string) {
  if (token.startsWith("g_")) return;
  await db.from("emp_sessions").update({ expires_at: new Date(Date.now() + 30 * 86400000).toISOString() }).eq("token_hash", await sha(token));
}

function csvCell(v: unknown) { const s = String(v ?? ""); return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }
const fileSafe = (s: string) => s.replace(/[^A-Za-z0-9-]/g, "").slice(0, 40) || "load";

Deno.serve(async (req) => {
  const origin = req.headers.get("Origin");
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors(origin) });
  if (req.method !== "POST") return json({ ok: false, message: "Method not allowed" }, origin);
  try {
    const b = await req.json().catch(() => ({}));
    const action = String(b.action || "");

    if (action === "login") {
      const id = Number(b.emp_id);
      if (!Number.isSafeInteger(id) || id <= 0) return json({ ok: false, message: "Enter your employee ID." }, origin);
      const r = await rpc("emp_login", { p_emp_id: id, p_pin: str(b.pin, 12) });
      if (!r?.ok) return json({ ok: false, message: r?.error || "Employee ID or PIN not recognized." }, origin);
      const me = await who(r.token);
      return json({ ok: true, token: r.token, emp_id: id, name: me?.name || "" }, origin);
    }

    if (action === "guest_login") {
      const name = str(b.name, 60).replace(/\s+/g, " ").trim();
      const code = str(b.code, 20).trim();
      if (name.length < 2) return json({ ok: false, message: "Enter your first and last name." }, origin);
      const { data: s } = await db.from("rcv_settings").select("guest_code, guest_until").eq("id", 1).maybeSingle();
      const until = s?.guest_until ? new Date(s.guest_until + "T23:59:59-06:00").getTime() : 0;
      if (!s?.guest_code || until < Date.now()) return json({ ok: false, message: "Crew sign-in is turned off. Ask the LWH manager." }, origin);
      if (code !== s.guest_code) return json({ ok: false, message: "That crew code is not right." }, origin);
      const tok = "g_" + [...crypto.getRandomValues(new Uint8Array(32))].map((x) => x.toString(16).padStart(2, "0")).join("");
      const label = name + " (crew)";
      const ins = await db.from("rcv_guest_sessions").insert({ token_hash: await sha(tok), name: label, expires_at: new Date(until).toISOString() });
      if (ins.error) throw ins.error;
      return json({ ok: true, token: tok, emp_id: 0, name: label, guest: true }, origin);
    }

    const token = str(b.token, 200);
    const me = await who(token);
    if (!me) return json({ ok: false, error: "signed_out", message: "Please sign in again." }, origin);

    if (action === "me") { await touch(token); return json({ ok: true, ...me }, origin); }
    if (action === "logout") {
      if (me.guest) await db.from("rcv_guest_sessions").delete().eq("token_hash", await sha(token));
      else await rpc("emp_logout", { p_token: token }).catch(() => null);
      return json({ ok: true }, origin);
    }

    if (action === "setup") {
      await touch(token);
      const { data: items, error } = await db.from("cust_item_master")
        .select("item_number, model_group, ship_to, model_description").eq("customer", "CFMOTO").order("sort_order");
      if (error) throw error;
      const { data: s } = await db.from("rcv_settings").select("email_to").eq("id", 1).maybeSingle();
      // VINs already received, so the phone can warn about duplicates with no signal:
      // CFMOTO units in BirdsEye inventory (hourly sync) + units on receiving loads from the last 120 days.
      const { data: inv } = await db.from("current_inventory").select("customer_id, warehouse, lot_number")
        .eq("customer", "CFMOTO").limit(20000);
      const since = new Date(Date.now() - 120 * 86400000).toISOString();
      const { data: rl } = await db.from("rcv_lines").select("vin, load_id").gte("created_at", since).neq("vin", "").limit(20000);
      const { data: rld } = await db.from("rcv_loads").select("id, po, bol_no, consignee, status").gte("created_at", since).limit(5000);
      const loadById = new Map((rld || []).map((l) => [l.id, l]));
      const vins = new Map<string, string>();
      // deno-lint-ignore no-explicit-any
      (inv || []).forEach((r: any) => r.customer_id && vins.set(String(r.customer_id).toUpperCase(), `in BirdsEye inventory (${r.warehouse || ""}, lot ${r.lot_number || ""})`));
      // deno-lint-ignore no-explicit-any
      (rl || []).forEach((r: any) => {
        const l = loadById.get(r.load_id);
        if (l && l.status !== "void" && !vins.has(r.vin)) vins.set(r.vin, `on receiving load PO ${l.po || l.bol_no || "?"} (${l.consignee || ""})|${r.load_id}`);
      });
      // Inbound dock appointments (Dock Appointments app) and ArcBest's shipment list, to check the PO / BOL read off the photo.
      const from = new Date(Date.now() - 5 * 86400000).toISOString(), to = new Date(Date.now() + 5 * 86400000).toISOString();
      const { data: ap } = await db.from("appt_appointments").select("ref_no, start_at, carrier_name, trailer_no, seal_no, status, door")
        .eq("direction", "IN").in("status", ["BOOKED", "DONE"]).gte("start_at", from).lte("start_at", to).order("start_at").limit(1000);
      const { data: sh } = await db.from("appt_shipments").select("ref_no, ext_ref, ship_date, origin, model, qty")
        .gte("ship_date", new Date(Date.now() - 45 * 86400000).toISOString().slice(0, 10)).limit(3000);
      return json({
        ok: true, ...me, email_to: s?.email_to || "",
        appts: (ap || []).map((a) => ({ po: a.ref_no, at: a.start_at, carrier: a.carrier_name, trailer: a.trailer_no, seal: a.seal_no, status: a.status, door: a.door })),
        ships: (sh || []).map((x) => ({ ref: x.ref_no, ext: x.ext_ref, date: x.ship_date, origin: x.origin, model: x.model, qty: x.qty })),
        items: (items || []).map((i) => ({ item: i.item_number, desc: i.model_description, group: i.model_group, ship_to: i.ship_to })),
        vins: [...vins.entries()].map(([vin, where]) => ({ vin, where })),
      }, origin);
    }

    if (action === "sync") {
      const load = b.load || {};
      const lines = Array.isArray(b.lines) ? b.lines : [];
      if (!UUID.test(String(load.id || ""))) return json({ ok: false, message: "Bad load id." }, origin);
      if (lines.length > 500 || lines.some((l: { id?: string }) => !UUID.test(String(l.id || "")))) return json({ ok: false, message: "Bad lines." }, origin);
      const r = await rpc("rcv_sync", { p_load: load, p_lines: lines, p_emp: me.emp_id, p_name: me.name });
      return json(r, origin);
    }

    if (action === "photo") {
      const p = b.photo || {};
      const loadId = String(b.load_id || "");
      if (!UUID.test(loadId) || !UUID.test(String(p.id || ""))) return json({ ok: false, message: "Bad photo id." }, origin);
      const kind = KINDS.includes(p.kind) ? p.kind : "BOL";
      const mime = p.mime === "application/pdf" ? "application/pdf" : "image/jpeg";
      const { data: have } = await db.from("rcv_photos").select("id").eq("id", p.id).maybeSingle();
      if (have) return json({ ok: true, duplicate: true }, origin);
      const { data: ld } = await db.from("rcv_loads").select("id").eq("id", loadId).maybeSingle();
      if (!ld) return json({ ok: false, error: "no_load", message: "Sync the load before its photos." }, origin);
      const bytes = decodeBase64(String(p.data || ""));
      if (!bytes.length || bytes.length > 15 * 1024 * 1024) return json({ ok: false, message: "Photo is empty or too big." }, origin);
      const path = `${loadId}/${kind.toLowerCase()}-${p.id}.${mime === "application/pdf" ? "pdf" : "jpg"}`;
      const up = await db.storage.from(BUCKET).upload(path, bytes, { contentType: mime, upsert: true });
      if (up.error) throw up.error;
      const ins = await db.from("rcv_photos").upsert({
        id: p.id, load_id: loadId, kind, path, mime, bytes: bytes.length,
        taken_at: p.taken_at || null, taken_by: me.name,
      });
      if (ins.error) throw ins.error;
      return json({ ok: true }, origin);
    }

    if (action === "email") {
      const loadId = String(b.load_id || "");
      if (!UUID.test(loadId)) return json({ ok: false, message: "Bad load id." }, origin);
      const { data: load } = await db.from("rcv_loads").select("*").eq("id", loadId).maybeSingle();
      if (!load) return json({ ok: false, error: "no_load", message: "Load is not on the server yet." }, origin);
      if (load.status !== "closed") return json({ ok: false, message: "Close the load before emailing it." }, origin);
      if (load.email_status === "sent" && !b.resend) return json({ ok: true, duplicate: true, email_to: load.email_to, office_ref: load.office_ref }, origin);

      const { data: lines } = await db.from("rcv_lines").select("*").eq("load_id", loadId).order("line_no");
      const { data: photos } = await db.from("rcv_photos").select("id, kind, path, mime, bytes, created_at").eq("load_id", loadId).order("created_at", { ascending: false });
      // The phone tells us what it has; only email once the server has all of it.
      if (Number.isFinite(Number(b.lines)) && (lines || []).length !== Number(b.lines)) return json({ ok: false, error: "incomplete", message: "Lines still syncing." }, origin);
      if (Number.isFinite(Number(b.photos)) && (photos || []).length < Number(b.photos)) return json({ ok: false, error: "incomplete", message: "Photos still uploading." }, origin);
      const packet = (photos || []).find((p) => p.kind === "Packet");
      if (!packet) return json({ ok: false, error: "incomplete", message: "PDF still uploading." }, origin);

      const { data: s } = await db.from("rcv_settings").select("*").eq("id", 1).maybeSingle();
      if (!s?.gas_url || !s?.gas_key) return json({ ok: false, message: "Email relay is not set up (rcv_settings)." }, origin);

      const dl = await db.storage.from(BUCKET).download(packet.path);
      if (dl.error) throw dl.error;
      const pdf64 = encodeBase64(new Uint8Array(await dl.data.arrayBuffer()));

      const head = ["Line", "Item", "Description", "Lot", "VIN (Customer ID)", "Color", "Qty", "Scanned at", "Scanned by"];
      const csv = [head.join(",")].concat((lines || []).map((l) =>
        [l.line_no, l.item, l.item_desc, l.lot, l.vin, l.color, l.qty,
          l.scanned_at ? new Date(l.scanned_at).toLocaleString("en-US", { timeZone: "America/Chicago" }) : "", l.scanned_by].map(csvCell).join(","))).join("\r\n");

      const name = `${load.arrived_on || ""} ${load.consignee} ${fileSafe(load.po || load.bol_no)}`.trim();
      const body = {
        action: "load", key: s.gas_key, to: s.email_to, cc: s.email_cc,
        load: {
          id: load.id, consignee: load.consignee, consignee_name: load.consignee_name, shipper: load.shipper,
          shipper_name: load.shipper_name, bill_to: load.bill_to, po: load.po, order_no: load.order_no, bol_no: load.bol_no,
          arcbest_ref: load.arcbest_ref, carrier: load.carrier, trailer: load.trailer, seal: load.seal,
          expected_pcs: load.expected_pcs, lot: load.lot, arrived_on: load.arrived_on, notes: load.notes,
          started_by: load.started_by, closed_by: load.closed_by, closed_at: load.closed_at, bol_vins: load.bol_vins,
          photos: (photos || []).filter((p) => p.kind !== "Packet").length,
        },
        lines: (lines || []).map((l) => ({ n: l.line_no, item: l.item, item_desc: l.item_desc, lot: l.lot, vin: l.vin, color: l.color, qty: l.qty })),
        warnings: Array.isArray(b.warnings) ? b.warnings.slice(0, 50).map((w: unknown) => str(w, 200)) : [],
        pdf: { name: name + ".pdf", data: pdf64 },
        csv: { name: name + ".csv", data: encodeBase64(new TextEncoder().encode(csv)) },
      };

      let r: { ok?: boolean; error?: string; ref?: string; emailedTo?: string } = {};
      try {
        const res = await fetch(s.gas_url, { method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" }, body: JSON.stringify(body), redirect: "follow" });
        const text = await res.text();
        try { r = JSON.parse(text); } catch { r = { ok: false, error: "The email relay sent back something unexpected (is the new Code.gs deployed?)." }; }
        if (!r.ok && /unknown action/i.test(String(r.error || ""))) r.error = "The Apps Script email relay needs the v2 Code.gs (Deploy > Manage deployments > New version).";
      } catch (e) { r = { ok: false, error: "Could not reach the email relay: " + (e as Error).message }; }

      if (!r.ok) {
        await db.from("rcv_loads").update({ email_status: "failed", email_error: str(r.error, 500), updated_at: new Date().toISOString() }).eq("id", loadId);
        return json({ ok: false, error: "email_failed", message: r.error || "Email did not send." }, origin);
      }
      await db.from("rcv_loads").update({
        email_status: "sent", email_error: "", emailed_at: new Date().toISOString(),
        email_to: str(r.emailedTo || s.email_to, 500), office_ref: str(r.ref, 40), updated_at: new Date().toISOString(),
      }).eq("id", loadId);
      return json({ ok: true, email_to: r.emailedTo || s.email_to, office_ref: r.ref || "" }, origin);
    }

    return json({ ok: false, message: "Unknown action" }, origin);
  } catch (e) {
    console.error(e);
    return json({ ok: false, message: "Something went wrong on the server. It will try again." }, origin);
  }
});
