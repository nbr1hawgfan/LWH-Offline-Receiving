# LWH Offline Receiving (v2.3.0)

Inbound receiving for a site with phone data only (Zero Street to start). Built for CFMOTO units shipped to ArcBest.
Everything is saved on the phone first, synced to Supabase (LWH Companion) whenever there is signal, and each closed
load is emailed to the office with a PDF that has a barcode for every field the office keys into BirdsEye.

- App: https://nbr1hawgfan.github.io/LWH-Offline-Receiving/
- Backend: Supabase function `offline-receiving` + tables `rcv_loads`, `rcv_lines`, `rcv_photos`, `rcv_settings`, bucket `receiving`
- Email: the existing Apps Script web app (`gas/Code.gs`) is only the mail relay now

## On the floor
1. **Sign in** once with employee ID + the PTO / time off PIN (same as the Toolkit). The phone stays signed in.
   ArcBest crew / helpers with no LWH employee ID: first and last name + the **crew code** (Supabase `rcv_settings.guest_code`,
   works until `guest_until`; loads show "Name (crew)"). Change it: `update rcv_settings set guest_code = '123456', guest_until = '2027-01-15' where id = 1;`
   Turn it off: `update rcv_settings set guest_until = null where id = 1;` (crew phones are signed out on their next sync).
   No signal at all? "Start without signing in" works; loads wait on the phone until someone signs in.
2. **New load: take photo of the BOL.** The phone reads the BOL itself (no signal needed) and fills in:
   shipper (CFMOTO Mexico BOL = `CFMOTO`, ArcBest BOL from Laredo = `CWSLE`), PO / Bill-To Ref, order no, BOL no,
   pcs, carrier, trailer / container, seal, ArcBest ref, and the VINs and item listed on an ArcBest BOL.
   - Yellow = read from the photo. Red = the two reads disagree: check the paper.
   - The PO is checked against inbound **dock appointments** (Dock Appointments app). If the photo misread a digit,
     it offers the matching appointment's PO. You can also just pick the appointment.
   - Consignee is Zero Street (`LWHZE`). Hwy 45 (`LWHWHE`) is a backup site: turn on "Show backup sites" in Settings to use it. Bill-to `ARCFO`. Lot = today (`12-12-26`).
3. **Scan units** (opens by itself after the BOL is saved): a full-screen scanner walks through
   **1 Item → 2 VIN → 3 Color** for each unit, then saves it and starts the next one. The camera stays open.
   - Point at the whole unit label: the item and VIN barcodes are usually read together, so most units are
     *label, then color sheet*. The label's vehicle code is ignored.
   - The color barcode is always scanned (BirdsEye needs it) and must match the item number's color.
   - VIN: 17 characters + check digit. Duplicate VINs (this load, other loads, BirdsEye inventory) and VINs not on the
     ArcBest BOL list are flagged. Qty is 1 for units; non-unit items ask for qty.
   - Bluetooth / USB scanners work with the camera on or off. "Type it instead" for a label that won't scan.
4. **Photos:** BOL page(s), at least 3 load photos (company rule), damage (asks what is damaged).
5. **Close load and send:** builds the PDF on the phone, syncs, and emails the office. Read-only after that.

## What the office gets (one email per load)
- Subject: `Received: LWHZE | PO CFM-26CFTTN-647277-3 | BOL ARC120421AR | 5 units | RCV-yymmdd-####`
- Count check and "check before entering" warnings at the top
- **PDF:** page 1 = WMS entry sheet. Code 128 barcodes for shipper, consignee, bill-to, PO, order, BOL, lot, and per unit
  item / lot / VIN / color / qty. Then the BOL photos and the load / damage photos.
- CSV of the units. A row on the **Loads** tab of the receiving log sheet (with an "Entered in WMS" checkbox).

## Setup (once)
1. **Apps Script:** open the existing "LWH Offline Receiving" project, replace Code.gs with `gas/Code.gs`, save, then
   Deploy > Manage deployments > edit > Version: **New version** > Deploy. (Same /exec link and key; nothing else changes.)
   Until this is done loads still save to Supabase, but the email says the relay needs the v2 Code.gs.
2. **Recipients** live in Supabase, not in the app: `update rcv_settings set email_to = 'a@x.com, b@x.com' where id = 1;`
   (`email_cc` too). Today: tjennings@logistics-warehouse.com.
3. Each phone: open the app, Add to Home Screen, sign in, pick the site under Settings. The BOL reader (about 11 MB)
   downloads in the background the first time; Settings shows "BOL text reader: ready offline".

## Files
| File | What it does |
|---|---|
| `index.html`, `app.css`, `app.js` | the app (loads, scanning, sync queue) |
| `bol.js` | BOL photo reader (Tesseract.js on the phone) and the field parser for both BOL layouts |
| `packet.js` | PDF packet with barcodes (jsPDF + JsBarcode) |
| `config.js` | shipper / consignee / bill-to codes, colors, rules |
| `items.js` | built-in copy of the CFMOTO item list (live list replaces it after sign-in) |
| `sw.js` | offline cache. Bump `VERSION` with `APP_VERSION` in app.js on every release |
| `supabase/` | SQL and the `offline-receiving` function source (both already applied) |
| `gas/Code.gs` | email relay (v2 action `load`; the v1 `submit` path is unchanged) |

v1 receipts stay in the phone's storage untouched; v2 uses a new store.

## Libraries (bundled in `vendor/`)
Tesseract.js 5.1.1 + core + English data (Apache-2.0), jsPDF 4.2.1 (MIT), JsBarcode 3.12.3 (MIT), zxing-wasm 3.1.9 (ZXing-C++, Apache-2.0).
