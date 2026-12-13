/*
  LWH Offline Receiving 2.0 - settings. Change values here; the rest of the app reads them.
  After any change bump APP_VERSION in app.js and VERSION in sw.js together.
*/
window.LWH_CONFIG = {
  appName: 'LWH Receiving',

  // Supabase function that saves loads and sends the office email (LWH Companion project)
  api: 'https://tjivcqxnkftujceumdtx.supabase.co/functions/v1/offline-receiving',

  // Customer being received. Item list + VIN checks come from Supabase for this customer.
  customer: 'CFMOTO',

  // BirdsEye codes. Shipper is picked from the BOL photo; consignee defaults to the site set on each device.
  shippers: [
    { code: 'CFMOTO', name: 'CFMOTO Mexico (Apodaca, NL)' },
    { code: 'CWSLE', name: 'CWS Laredo, TX (ArcBest BOL)' }
  ],
  // backup: true = hidden unless "Show backup sites" is turned on in Settings (Hwy 45 has the network and BirdsEye)
  consignees: [
    { code: 'LWHZE', name: 'Zero Street' },
    { code: 'LWHWHE', name: '8501 State Hwy 45', backup: true }
  ],
  billTo: 'ARCFO',

  // Colors as they go into BirdsEye (Unique2). A color scan must match one of these or an alias.
  colors: ['NEBULA BLACK', 'TWILIGHT BLUE', 'FOREST GREEN', 'TT KANATI', 'ZEPHYR BLUE'],
  // If the color barcode sheet uses short codes, map them here, e.g. { 'NB': 'NEBULA BLACK' }
  colorAliases: {},

  // Item numbers not on the CFMOTO item list still count as items if they look like this (U27BZABBMUSEH, Z27CAAMBMUSE0)
  itemPattern: /^[A-Z]\d{2}[A-Z0-9]{8,12}$/,

  // VIN: 17 characters, no I/O/Q, check digit must match (all CFMOTO VINs on hand pass). Turn off only if a real VIN fails.
  vinCheckDigit: true,

  // Company rule: at least 3 photos of every inbound load (plus any damage)
  minLoadPhotos: 3,

  photo: { maxSide: 1800, quality: 0.72, maxPerLoad: 60 },

  // Closed and emailed loads older than this are removed from the device (they stay in Supabase and the email)
  keepSentDays: 21,

  weather: { lat: 35.3859, lon: -94.3985, label: 'Fort Smith' }
};
