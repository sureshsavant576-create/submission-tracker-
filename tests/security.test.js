"use strict";
/* Security tests for the Submission Tracker vault (v1.1 crypto, v1.2 two-stage submissions).
   Extracts the SECURITY CORE section from the shipped index.html and tests
   it against Node's crypto as an independent oracle, plus known vectors,
   migration, tamper, throttle, XSS and malicious-backup cases.
   Run: node tests/security.test.js */
const fs = require("fs");
const path = require("path");
const nodeCrypto = require("crypto");
const assert = require("assert");

const html = fs.readFileSync(
  path.join(__dirname, "..", "app", "src", "main", "assets", "index.html"), "utf8");
const start = html.indexOf("/* === SECURITY CORE START");
const end = html.indexOf("/* === SECURITY CORE END === */");
assert(start >= 0 && end > start, "security core markers not found");
const core = html.slice(start, end);
/* Evaluate the core in this context (it declares plain functions/vars). */
require("vm").runInThisContext(core, { filename: "security-core.js" });

let passed = 0;
function ok(name, fn) {
  fn();
  passed++;
  console.log("  ok - " + name);
}
const hex = (b) => Buffer.from(b).toString("hex");
const rand = (n) => new Uint8Array(nodeCrypto.randomBytes(n));

console.log("SHA-256 / HMAC / PBKDF2");
ok("sha256 known vector 'abc'", () => {
  assert.strictEqual(hex(sha256Bytes(utf8Encode("abc"))),
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});
ok("sha256 empty + 1,000,000 x 'a' vectors", () => {
  assert.strictEqual(hex(sha256Bytes(new Uint8Array(0))),
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  assert.strictEqual(hex(sha256Bytes(new Uint8Array(1000000).fill(0x61))),
    "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0");
});
ok("sha256 matches Node for random lengths (incl. padding edges)", () => {
  for (const len of [1, 55, 56, 57, 63, 64, 65, 119, 120, 127, 128, 1000, 65537]) {
    const data = rand(len);
    assert.strictEqual(hex(sha256Bytes(data)),
      nodeCrypto.createHash("sha256").update(data).digest("hex"), "len " + len);
  }
});
ok("hmac-sha256 RFC 4231 test case 1", () => {
  const key = new Uint8Array(20).fill(0x0b);
  assert.strictEqual(hex(hmacSha256(key, utf8Encode("Hi There"))),
    "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7");
});
ok("hmac-sha256 matches Node (incl. >64-byte key)", () => {
  for (const klen of [1, 16, 32, 64, 65, 131]) {
    const key = rand(klen), msg = rand(200);
    assert.strictEqual(hex(hmacSha256(key, msg)),
      nodeCrypto.createHmac("sha256", key).update(msg).digest("hex"));
  }
});
ok("pbkdf2-hmac-sha256 known vectors", () => {
  assert.strictEqual(hex(pbkdf2Sha256(utf8Encode("password"), utf8Encode("salt"), 1, 32)),
    "120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b");
  assert.strictEqual(hex(pbkdf2Sha256(utf8Encode("password"), utf8Encode("salt"), 4096, 32)),
    "c5e478d59288c841aa530db6845c4c8d962893a001ce4e11a4963873aa98134a");
});
ok("pbkdf2 matches Node (multi-block dkLen)", () => {
  const pw = rand(20), salt = rand(16);
  assert.strictEqual(hex(pbkdf2Sha256(pw, salt, 500, 64)),
    nodeCrypto.pbkdf2Sync(pw, salt, 500, 64, "sha256").toString("hex"));
});

console.log("ChaCha20");
ok("chacha20 matches Node chacha20-poly1305 ciphertext (counter=1)", () => {
  for (const len of [0, 1, 63, 64, 65, 200, 5000]) {
    const key = rand(32), nonce = rand(12), data = rand(len);
    const cipher = nodeCrypto.createCipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
    const expected = Buffer.concat([cipher.update(data), cipher.final()]);
    assert.strictEqual(hex(chacha20(key, nonce, 1, data)), expected.toString("hex"), "len " + len);
  }
});
ok("chacha20 RFC 8439 encryption example", () => {
  const key = new Uint8Array(32).map((_, i) => i);
  const nonce = hexDecode("000000000000004a00000000");
  const pt = utf8Encode("Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.");
  const ct = chacha20(key, nonce, 1, pt);
  assert(hex(ct).startsWith("6e2e359a2568f98041ba0728dd0d6981"), hex(ct).slice(0, 32));
  assert.strictEqual(utf8Decode(chacha20(key, nonce, 1, ct)), utf8Decode(pt));
});

console.log("Vault");
const sampleState = () => sanitizeState({
  subjects: [
    { id: "s1", name: "Computer Networks", type: "Theory", items: [
      { id: "i1", kind: "aba", name: "ABA", status: "done", due: "2026-12-20", marks: "9/10", notes: "héllo 🎓" },
      { id: "i2", kind: "module", name: "Module Test 1", status: "attended", due: "", marks: "", notes: "" }
    ]},
    { id: "s2", name: "NCC", type: "Zero-credit", items: [] }
  ],
  tasks: [{ id: "t1", title: "Revise", subjectId: "s1", due: "2026-12-13", priority: "high", done: false }],
  customTypes: { Studio: ["project", "report"] }
});
ok("vault round-trip with correct PIN (unicode preserved)", () => {
  const state = sampleState();
  const { vault } = makeVault("12345678", state, 20000);
  const opened = openVault("12345678", vault);
  assert(opened);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(opened.state)), JSON.parse(JSON.stringify(state)));
});
ok("wrong PIN rejected (verifier)", () => {
  const { vault } = makeVault("12345678", sampleState(), 20000);
  assert.strictEqual(openVault("87654321", vault), null);
  assert.strictEqual(openVault("1234567", vault), null);
});
ok("stored vault contains no plaintext / PIN / subject names", () => {
  const { vault } = makeVault("12345678", sampleState(), 20000);
  const blob = JSON.stringify(vault);
  for (const leak of ["Computer Networks", "12345678", "Revise", "héllo"])
    assert(!blob.includes(leak), "leaked: " + leak);
});
ok("tampered ciphertext / tag / nonce / salt / iter all fail", () => {
  const { vault } = makeVault("12345678", sampleState(), 20000);
  const flipB64 = (s) => { const b = Buffer.from(s, "base64"); b[0] ^= 1; return b.toString("base64"); };
  for (const mutate of [
    (v) => { v.data = flipB64(v.data); },
    (v) => { v.nonce = flipB64(v.nonce); },
    (v) => { v.tag = (v.tag[0] === "0" ? "1" : "0") + v.tag.slice(1); },
    (v) => { v.kdf.salt = flipB64(v.kdf.salt); },
    (v) => { v.kdf.iter += 1; },
    (v) => { v.verifier = "00".repeat(32); }
  ]) {
    const copy = JSON.parse(JSON.stringify(vault));
    mutate(copy);
    let result;
    try { result = openVault("12345678", copy); } catch (e) { result = "threw"; }
    assert(result === null || result === "threw", "tamper not detected");
  }
});
ok("absurd KDF params rejected before deriving (DoS guard)", () => {
  const { vault } = makeVault("12345678", sampleState(), 20000);
  const copy = JSON.parse(JSON.stringify(vault));
  copy.kdf.iter = 999999999;
  assert.throws(() => openVault("12345678", copy));
});
ok("each save uses a fresh nonce (same state encrypts differently)", () => {
  const state = sampleState();
  const a = makeVault("12345678", state, 20000).vault;
  const b = makeVault("12345678", state, 20000).vault;
  assert.notStrictEqual(a.data, b.data);
  assert.notStrictEqual(a.kdf.salt, b.kdf.salt);
});
ok("calibrated iterations within clamp", () => {
  const iter = calibrateIterations();
  assert(iter >= 100000 && iter <= 600000, String(iter));
  const t0 = Date.now();
  deriveMaster("12345678", rand(16), iter);
  console.log("    (calibrated " + iter + " iters, derive took " + (Date.now() - t0) + "ms on this machine)");
});

console.log("Legacy v1.0 migration");
ok("legacy hash format verified + data migrates to vault", () => {
  const salt = "mxyz123abc", pin = "13572468";
  const v1 = {
    pin: { salt, hash: legacyPinHashHex(pin, salt) },
    subjects: [{ id: "a", name: "Automata Theory", type: "Theory", items: [
      { id: "b", kind: "coursera", name: "Coursera", status: "in-progress", due: "", marks: "", notes: "keep me" }]}],
    tasks: [], customTypes: {}
  };
  /* wrong PIN must not verify */
  assert(!constTimeEq(hexDecode(v1.pin.hash), hexDecode(legacyPinHashHex("00000000", salt))));
  assert(constTimeEq(hexDecode(v1.pin.hash), hexDecode(legacyPinHashHex(pin, salt))));
  const migratedState = sanitizeState(v1);
  const { vault } = makeVault(pin, migratedState, 20000);
  const opened = openVault(pin, vault);
  assert.strictEqual(opened.state.subjects[0].items[0].notes, "keep me");
  assert.strictEqual(opened.state.subjects[0].items[0].status, "in-progress");
  assert(!("pin" in opened.state), "legacy PIN must not survive migration");
});

console.log("Backup");
ok("encrypted backup round-trip; wrong PIN -> null; no plaintext", () => {
  const backup = makeBackup("12345678", sampleState(), 20000);
  const blob = JSON.stringify(backup);
  assert(!blob.includes("Computer Networks") && !blob.includes("12345678"));
  assert(openBackup("12345678", backup));
  assert.strictEqual(openBackup("99999999", backup), null);
});
ok("tampered backup rejected", () => {
  const backup = makeBackup("12345678", sampleState(), 20000);
  const b = Buffer.from(backup.data, "base64"); b[3] ^= 0xff;
  backup.data = b.toString("base64");
  assert.strictEqual(openBackup("12345678", backup), null);
});

console.log("Throttle");
ok("delay schedule: 4 free, then 30s doubling, 5min cap, never permanent", () => {
  assert.strictEqual(throttleDelayMs(0), 0);
  assert.strictEqual(throttleDelayMs(4), 0);
  assert.strictEqual(throttleDelayMs(5), 30000);
  assert.strictEqual(throttleDelayMs(6), 60000);
  assert.strictEqual(throttleDelayMs(7), 120000);
  assert.strictEqual(throttleDelayMs(8), 240000);
  assert.strictEqual(throttleDelayMs(9), 300000);
  assert.strictEqual(throttleDelayMs(1000), 300000);
});

console.log("XSS escaping + malicious backup sanitisation");
ok("esc() neutralises markup, quotes, event handlers", () => {
  assert.strictEqual(esc('<script>alert(1)</script>'), "&lt;script&gt;alert(1)&lt;/script&gt;");
  assert.strictEqual(esc('"><img src=x onerror=alert(1)>'),
    "&quot;&gt;&lt;img src=x onerror=alert(1)&gt;");
  assert.strictEqual(esc("a'b&c"), "a&#39;b&amp;c");
  assert.strictEqual(esc(null), "");
});
ok("crafted backup: script ids/status/priority/type neutralised, PIN ignored", () => {
  const evil = JSON.parse(JSON.stringify({
    pin: { salt: "x", hash: "00".repeat(32) },
    subjects: [{
      id: "');alert(1);//", name: "<svg onload=alert(1)>", type: 'Theory"><script>',
      items: [{ id: 'x" onclick="alert(1)', kind: "evil", name: "n", status: 'done" onclick="x',
                due: "2026-13-40", marks: "<b>", notes: "</textarea><script>alert(1)</script>" }]
    }],
    tasks: [{ id: "t", title: "x", subjectId: "');alert(1);//", due: "not-a-date",
              priority: 'high" onclick="alert(1)', done: "yes" }],
    customTypes: JSON.parse('{"__proto__":["aba"],"constructor":["aba"],"Studio":["aba","__proto__","bogus"]}')
  }));
  const clean = sanitizeState(evil);
  assert(!("pin" in clean));
  assert(/^[A-Za-z0-9_-]+$/.test(clean.subjects[0].id), clean.subjects[0].id);
  assert(/^[A-Za-z0-9_-]+$/.test(clean.subjects[0].items[0].id));
  assert.strictEqual(clean.subjects[0].items[0].kind, "custom");
  assert.strictEqual(clean.subjects[0].items[0].status, "pending");
  assert.strictEqual(clean.subjects[0].items[0].due, "");
  assert.strictEqual(clean.tasks[0].priority, "medium");
  assert.strictEqual(clean.tasks[0].done, false);
  assert.strictEqual(clean.tasks[0].due, "");
  /* task subject link remapped to the sanitised subject id */
  assert.strictEqual(clean.tasks[0].subjectId, clean.subjects[0].id);
  assert(!Object.prototype.hasOwnProperty.call(clean.customTypes, "__proto__"));
  assert(!Object.prototype.hasOwnProperty.call(clean.customTypes, "constructor"));
  assert.deepStrictEqual(clean.customTypes.Studio, ["aba"]);
  assert.strictEqual({}.polluted, undefined);
  /* rendering safety: every user string passes through esc() in the app;
     the raw payload must not survive esc() */
  assert(!esc(clean.subjects[0].name).includes("<svg"));
  assert(!esc(clean.subjects[0].items[0].notes).includes("</textarea>"));
});
ok("absurd structures rejected", () => {
  assert.throws(() => sanitizeState(null));
  assert.throws(() => sanitizeState({ subjects: "nope" }));
  assert.throws(() => sanitizeState({ subjects: new Array(201).fill({ name: "x", items: [] }) }));
  assert.throws(() => sanitizeState({ subjects: [], tasks: new Array(1001).fill({ title: "x" }) }));
  assert.throws(() => sanitizeState({ subjects: [{ name: "x", items: new Array(201).fill({ name: "y" }) }] }));
  assert.throws(() => sanitizeState({ subjects: [{ name: "   ", items: [] }] }));
});
ok("sanitizeStateSafe repairs own-vault damage instead of bricking unlock", () => {
  /* strict mode (backup restore) still rejects these */
  assert.throws(() => sanitizeState({ subjects: [{ name: "x", items: [null] }] }));
  const repaired = sanitizeStateSafe({ subjects: [
    { id: "a", name: "Computer Networks", type: "Theory", items: [
      { id: "i1", kind: "aba", name: "ABA", status: "done", due: "", marks: "", notes: "" },
      null, "junk", 42] },
    { id: "b", name: "   ", type: "Lab", items: [] },
    null],
    tasks: [{ id: "t", title: "Task", subjectId: "a", due: "", priority: "high", done: false }, null],
    customTypes: {} });
  assert.strictEqual(repaired.subjects.length, 2, "bad subject entry skipped, good ones kept");
  assert.strictEqual(repaired.subjects[0].items.length, 1, "bad items skipped");
  assert.strictEqual(repaired.subjects[0].items[0].completed, true, "legacy done still migrates");
  assert.strictEqual(repaired.subjects[0].items[0].submitted, false);
  assert.strictEqual(repaired.subjects[1].name, "Subject", "blank name gets a safe default");
  assert.strictEqual(repaired.tasks.length, 1);
  /* missing/garbage top-level shapes repair to empty, never throw */
  assert.deepStrictEqual(sanitizeStateSafe(null).subjects, []);
  assert.deepStrictEqual(sanitizeStateSafe({ subjects: "nope", tasks: 7 }).subjects, []);
  /* over the strict cap but legitimate: repair keeps them (bounded) */
  const many = sanitizeStateSafe({ subjects: new Array(250).fill(0).map((_, i) =>
    ({ name: "S" + i, items: [] })), tasks: [] });
  assert.strictEqual(many.subjects.length, 250);
});
ok("errorCode leaks nothing but a safe class name", () => {
  assert.strictEqual(errorCode(new TypeError("secret note text 12345678")), "TypeError");
  assert.strictEqual(errorCode({ name: "<script>alert(1)</script>" }), "scriptalert1script");
  assert.strictEqual(errorCode(null), "Error");
  assert.strictEqual(errorCode({}), "Error");
  assert(!errorCode(new Error("pin 12345678")).includes("12345678"));
});
ok("duplicate ids de-duplicated", () => {
  const clean = sanitizeState({ subjects: [
    { id: "same", name: "A", type: "Theory", items: [] },
    { id: "same", name: "B", type: "Lab", items: [] }], tasks: [] });
  assert.notStrictEqual(clean.subjects[0].id, clean.subjects[1].id);
});
ok("uid uses secure randomness format + uniqueness", () => {
  const seen = new Set();
  for (let i = 0; i < 1000; i++) {
    const id = uid();
    assert(/^[0-9a-f]{18}$/.test(id));
    seen.add(id);
  }
  assert.strictEqual(seen.size, 1000);
});
ok("constTimeEq correctness", () => {
  assert(constTimeEq(new Uint8Array([1, 2]), new Uint8Array([1, 2])));
  assert(!constTimeEq(new Uint8Array([1, 2]), new Uint8Array([1, 3])));
  assert(!constTimeEq(new Uint8Array([1]), new Uint8Array([1, 2])));
});

console.log("Two-stage submission (Completed by me / Submitted to faculty)");
const stageItem = (over) => Object.assign({
  id: "i", kind: "aba", name: "ABA", status: "pending",
  completed: false, completedAt: "", submitted: false, submittedAt: "",
  due: "", marks: "", notes: ""
}, over || {});
ok("toggle completed on/off records and clears date", () => {
  const it = stageItem();
  setItemStage(it, "completed", true, "2026-12-12");
  assert.strictEqual(it.completed, true);
  assert.strictEqual(it.completedAt, "2026-12-12");
  assert.strictEqual(it.submitted, false);
  assert.strictEqual(it.status, "in-progress");
  assert(itemNeedsSubmit(it));
  assert(!itemFullyDone(it), "completed alone is not fully done");
  setItemStage(it, "completed", true, "2026-12-20"); /* re-tick keeps original date */
  assert.strictEqual(it.completedAt, "2026-12-12");
  setItemStage(it, "completed", false, "2026-12-21");
  assert.strictEqual(it.completed, false);
  assert.strictEqual(it.completedAt, "");
  assert.strictEqual(it.status, "pending");
});
ok("submitted implies completed; uncomplete clears submitted", () => {
  const it = stageItem();
  setItemStage(it, "submitted", true, "2026-12-13");
  assert.strictEqual(it.completed, true);
  assert.strictEqual(it.completedAt, "2026-12-13");
  assert.strictEqual(it.submitted, true);
  assert.strictEqual(it.submittedAt, "2026-12-13");
  assert.strictEqual(it.status, "done");
  assert(itemFullyDone(it));
  assert(!itemNeedsSubmit(it));
  setItemStage(it, "submitted", false, "2026-12-14");
  assert.strictEqual(it.submitted, false);
  assert.strictEqual(it.submittedAt, "");
  assert.strictEqual(it.completed, true, "unsubmit keeps completed");
  assert.strictEqual(it.completedAt, "2026-12-13");
  assert.strictEqual(it.status, "in-progress");
  setItemStage(it, "submitted", true, "2026-12-15");
  setItemStage(it, "completed", false, "2026-12-16");
  assert.strictEqual(it.completed, false);
  assert.strictEqual(it.submitted, false, "uncomplete also unsubmits");
  assert.strictEqual(it.submittedAt, "");
  assert.strictEqual(it.status, "pending");
});
ok("module tests have no stages", () => {
  const it = stageItem({ kind: "module", status: "attended" });
  setItemStage(it, "submitted", true, "2026-12-13");
  assert.strictEqual(it.completed, false);
  assert.strictEqual(it.submitted, false);
  assert.strictEqual(it.status, "attended");
  assert(itemFullyDone(it));
  assert(!itemNeedsSubmit(it));
});
ok("migration: legacy done -> completed, NOT submitted; others unchanged", () => {
  const clean = sanitizeState({ subjects: [{ id: "s", name: "CN", type: "Theory", items: [
    { id: "1", kind: "aba", name: "ABA", status: "done", due: "", marks: "", notes: "" },
    { id: "2", kind: "coursera", name: "Coursera", status: "in-progress", due: "", marks: "", notes: "" },
    { id: "3", kind: "report", name: "Report", status: "pending", due: "", marks: "", notes: "" },
    { id: "4", kind: "module", name: "Module Test 1", status: "attended", due: "", marks: "", notes: "" }
  ] }], tasks: [] });
  const [aba, coursera, report, mod] = clean.subjects[0].items;
  assert.strictEqual(aba.completed, true);
  assert.strictEqual(aba.submitted, false, "submission never assumed on migration");
  assert.strictEqual(aba.status, "in-progress");
  assert(itemNeedsSubmit(aba));
  assert.strictEqual(coursera.completed, false);
  assert.strictEqual(coursera.status, "in-progress");
  assert.strictEqual(report.completed, false);
  assert.strictEqual(report.status, "pending");
  assert.strictEqual(mod.completed, false);
  assert.strictEqual(mod.submitted, false);
  assert.strictEqual(mod.status, "attended");
});
ok("new stage fields survive sanitize; bogus values sanitised", () => {
  const clean = sanitizeState({ subjects: [{ id: "s", name: "CN", type: "Theory", items: [
    { id: "1", kind: "aba", name: "ABA", status: "done", completed: true, completedAt: "2026-12-10",
      submitted: true, submittedAt: "2026-12-11", due: "", marks: "", notes: "" },
    { id: "2", kind: "aba", name: "Bogus types", status: "done", completed: "yes", submitted: 1,
      completedAt: "2026-13-01", submittedAt: { evil: true }, due: "", marks: "", notes: "" },
    { id: "3", kind: "report", name: "Submitted w/o completed", status: "pending", completed: false,
      submitted: true, completedAt: "", submittedAt: "2026-12-11", due: "", marks: "", notes: "" },
    { id: "4", kind: "report", name: "Dates without stages", status: "pending", completed: false,
      submitted: false, completedAt: "2026-12-10", submittedAt: "2026-12-11", due: "", marks: "", notes: "" },
    JSON.parse('{"id":"5","kind":"custom","name":"Proto","status":"pending","completed":true,'
      + '"completedAt":"2026-12-10","submitted":false,"submittedAt":"","due":"","marks":"","notes":"",'
      + '"__proto__":{"polluted":true}}')
  ] }], tasks: [] });
  const items = clean.subjects[0].items;
  assert.strictEqual(items[0].completedAt, "2026-12-10");
  assert.strictEqual(items[0].submittedAt, "2026-12-11");
  assert.strictEqual(items[0].status, "done");
  /* non-boolean stage values do not count; legacy "done" mapping applies
     only when both fields are absent, here they are present-but-bogus */
  assert.strictEqual(items[1].completed, false);
  assert.strictEqual(items[1].submitted, false);
  assert.strictEqual(items[1].completedAt, "");
  assert.strictEqual(items[1].submittedAt, "");
  assert.strictEqual(items[2].completed, true, "submitted implies completed");
  assert.strictEqual(items[2].status, "done");
  assert.strictEqual(items[3].completedAt, "", "date cleared when stage off");
  assert.strictEqual(items[3].submittedAt, "");
  assert.strictEqual(items[4].completed, true);
  assert.strictEqual({}.polluted, undefined);
});
ok("backup round-trip keeps stages; old backups migrate on restore", () => {
  const state = sanitizeState({ subjects: [{ id: "s", name: "CN", type: "Theory", items: [
    { id: "1", kind: "aba", name: "ABA", status: "done", completed: true, completedAt: "2026-12-10",
      submitted: true, submittedAt: "2026-12-11", due: "", marks: "", notes: "" } ] }], tasks: [] });
  const backup = makeBackup("12345678", state, 20000);
  const restored = sanitizeState(openBackup("12345678", backup));
  assert.strictEqual(restored.subjects[0].items[0].submitted, true);
  assert.strictEqual(restored.subjects[0].items[0].submittedAt, "2026-12-11");
  /* v1.1 encrypted backup payload: items have status only, no stage fields */
  const oldPayload = { subjects: [{ id: "s", name: "CN", type: "Theory", items: [
    { id: "1", kind: "aba", name: "ABA", status: "done", due: "", marks: "", notes: "" } ] }],
    tasks: [], customTypes: {} };
  const oldBackup = makeBackup("12345678", oldPayload, 20000);
  const migrated = sanitizeState(openBackup("12345678", oldBackup));
  assert.strictEqual(migrated.subjects[0].items[0].completed, true);
  assert.strictEqual(migrated.subjects[0].items[0].submitted, false);
  /* v1.0 plaintext backup payload: same mapping, PIN field ignored */
  const legacy = sanitizeState(Object.assign({ pin: { salt: "x", hash: "00".repeat(32) } }, oldPayload));
  assert.strictEqual(legacy.subjects[0].items[0].completed, true);
  assert.strictEqual(legacy.subjects[0].items[0].submitted, false);
  assert(!("pin" in legacy));
});
ok("dashboard stats: completed vs submitted vs need-to-submit vs overdue", () => {
  const subjects = sanitizeState({ subjects: [
    { id: "s1", name: "CN", type: "Theory", items: [
      { id: "1", kind: "aba", name: "ABA", status: "in-progress", completed: true,
        completedAt: "2026-12-10", submitted: false, submittedAt: "", due: "2026-12-11", marks: "", notes: "" },
      { id: "2", kind: "coursera", name: "Coursera", status: "done", completed: true,
        completedAt: "2026-12-09", submitted: true, submittedAt: "2026-12-10", due: "2026-12-11", marks: "", notes: "" },
      { id: "3", kind: "module", name: "Module Test 1", status: "attended", due: "2026-12-11", marks: "", notes: "" },
      { id: "4", kind: "module", name: "Module Test 2", status: "pending", due: "2026-12-11", marks: "", notes: "" }
    ] },
    { id: "s2", name: "DevOps Lab", type: "Lab", items: [
      { id: "5", kind: "report", name: "Report Finalisation", status: "pending",
        completed: false, submitted: false, due: "2026-12-20", marks: "", notes: "" }
    ] }
  ], tasks: [] }).subjects;
  const stats = submissionStats(subjects, "2026-12-12");
  assert.strictEqual(stats.submissionItems, 3);
  assert.strictEqual(stats.completed, 2);
  assert.strictEqual(stats.submitted, 1);
  assert.strictEqual(stats.needSubmit.length, 1);
  assert.strictEqual(stats.needSubmit[0].itemName, "ABA");
  assert.strictEqual(stats.moduleAttended, 1);
  assert.strictEqual(stats.moduleTotal, 2);
  assert.strictEqual(stats.fullyDone, 2, "submitted + attended only");
  assert.strictEqual(stats.totalItems, 5);
  /* overdue: ABA (completed but not submitted) + pending module test;
     submitted Coursera and attended module test are NOT overdue */
  assert.deepStrictEqual(stats.overdue.map((o) => o.itemName), ["ABA", "Module Test 2"]);
  assert.strictEqual(stats.overdue[0].needsSubmit, true);
});

console.log("Internals + quiz (v1.4)");
ok("sanitize keeps internal/quiz kinds, cleans marks, exam statuses only", () => {
  const clean = sanitizeState({ subjects: [{ id: "s", name: "CN Lab", type: "Lab", items: [
    { id: "1", kind: "internal", name: "Internal 1", status: "attended",
      marks: "18/20", due: "", notes: "" },
    { id: "2", kind: "internal", name: "Internal 2", status: "done",
      marks: "<script>alert(1)</script>19", due: "", notes: "" },
    { id: "3", kind: "quiz", name: "Quiz", status: "missed",
      marks: " 9.5 / 10 ", due: "", notes: "" },
    { id: "4", kind: "internal", name: "Internal 3", status: "pending",
      marks: 42, due: "", notes: "" }
  ] }], tasks: [], customTypes: { Studio: ["internals2", "quiz", "bogus"] } });
  const items = clean.subjects[0].items;
  assert.strictEqual(items[0].kind, "internal");
  assert.strictEqual(items[0].marks, "18/20");
  assert(itemFullyDone(items[0]), "attended internal counts done");
  assert(!isSubmissionItem(items[0]), "internal has no submission stages");
  assert.strictEqual(items[1].status, "pending", "exam status whitelist");
  assert(!items[1].marks.includes("<"), "marks stripped of markup: " + items[1].marks);
  assert.strictEqual(items[2].kind, "quiz");
  assert.strictEqual(items[2].marks, "9.5 / 10");
  assert.strictEqual(items[3].marks, "", "non-string marks cleared");
  assert.deepStrictEqual(clean.customTypes.Studio, ["internals2", "quiz"],
    "custom-type internals/quiz templates survive sanitize");
  assert.strictEqual(cleanMarks("18/20"), "18/20");
  assert.strictEqual(cleanMarks(""), "");
  assert.strictEqual(cleanMarks("abc"), "");
});
ok("migration adds internals/quiz once; deleted ones not resurrected", () => {
  const old = sanitizeState({ subjects: [
    { id: "t", name: "CN", type: "Theory", items: [
      { id: "a", kind: "aba", name: "ABA", status: "pending", due: "", marks: "", notes: "" }] },
    { id: "l", name: "CN Lab", type: "Lab", items: [
      { id: "p", kind: "project", name: "Open-Ended Project", status: "pending", due: "", marks: "", notes: "" }] },
    { id: "z", name: "EVS", type: "Zero-credit", items: [] },
    { id: "c", name: "Studio Sub", type: "Studio", items: [] }
  ], tasks: [], customTypes: { Studio: ["internals2", "quiz"] } });
  assert.strictEqual(old.schemaVersion, 0, "old data has no marker");
  assert.strictEqual(applyMigrations(old), true);
  const byId = Object.fromEntries(old.subjects.map((s) => [s.id, s]));
  assert.deepStrictEqual(byId.t.items.filter((i) => i.kind === "internal").map((i) => i.name),
    ["Internal 1", "Internal 2", "Internal 3"], "theory gets 3 internals");
  assert.deepStrictEqual(byId.l.items.filter((i) => i.kind === "internal").map((i) => i.name),
    ["Internal 1", "Internal 2"], "lab gets 2 internals");
  assert.deepStrictEqual(byId.z.items.map((i) => i.name),
    ["Internal 1", "Internal 2", "Internal 3", "Quiz"], "zero-credit gets 3 internals + quiz");
  assert.deepStrictEqual(byId.c.items.map((i) => i.name),
    ["Internal 1", "Internal 2", "Quiz"], "custom type templates migrate too");
  assert.strictEqual(old.schemaVersion, 2);
  const counts = old.subjects.map((s) => s.items.length);
  assert.strictEqual(applyMigrations(old), false, "second run is a no-op");
  assert.deepStrictEqual(old.subjects.map((s) => s.items.length), counts, "no duplicates");
  /* delete an internal + the quiz, save/reload shape, migrate again */
  byId.l.items = byId.l.items.filter((i) => i.name !== "Internal 2");
  byId.z.items = byId.z.items.filter((i) => i.kind !== "quiz");
  const reloaded = sanitizeState(JSON.parse(JSON.stringify(old)));
  assert.strictEqual(reloaded.schemaVersion, 2, "marker survives sanitize/backup");
  assert.strictEqual(applyMigrations(reloaded), false);
  assert(!reloaded.subjects[1].items.some((i) => i.name === "Internal 2"),
    "deleted internal not resurrected");
  assert(!reloaded.subjects[2].items.some((i) => i.kind === "quiz"),
    "deleted quiz not resurrected");
});
ok("backup round-trip keeps internals+marks; old backup gains them", () => {
  const state = sanitizeState({ subjects: [
    { id: "l", name: "DevOps Lab", type: "Lab", items: [
      { id: "i1", kind: "internal", name: "Internal 1", status: "attended",
        marks: "17/20", due: "", notes: "" }] },
    { id: "z", name: "NCC", type: "Zero-credit", items: [
      { id: "q1", kind: "quiz", name: "Quiz", status: "attended",
        marks: "9/10", due: "", notes: "" }] }
  ], tasks: [], customTypes: {}, schemaVersion: 2 });
  const restored = sanitizeState(openBackup("12345678", makeBackup("12345678", state, 20000)));
  assert.strictEqual(restored.subjects[0].items[0].marks, "17/20");
  assert.strictEqual(restored.subjects[1].items[0].marks, "9/10");
  /* pre-v1.4 backup payload: no internals, no schemaVersion */
  const oldPayload = { subjects: [
    { id: "l", name: "DevOps Lab", type: "Lab", items: [
      { id: "p", kind: "project", name: "Open-Ended Project", status: "pending", due: "", marks: "", notes: "" }] },
    { id: "z", name: "EVS", type: "Zero-credit", items: [] }
  ], tasks: [], customTypes: {} };
  const migrated = sanitizeState(openBackup("12345678", makeBackup("12345678", oldPayload, 20000)));
  assert.strictEqual(applyMigrations(migrated), true);
  assert.strictEqual(migrated.subjects[0].items.filter((i) => i.kind === "internal").length, 2);
  assert.deepStrictEqual(migrated.subjects[1].items.map((i) => i.name),
    ["Internal 1", "Internal 2", "Internal 3", "Quiz"]);
});

console.log("Not given by teacher (v1.4)");
ok("not-given toggle clears stages; unset returns to pending; stages blocked while not given", () => {
  const it = { id: "1", kind: "aba", name: "ABA", status: "done",
    completed: true, completedAt: "2026-12-10", submitted: true,
    submittedAt: "2026-12-11", notGiven: false, due: "2026-12-01", marks: "", notes: "" };
  setItemNotGiven(it, true);
  assert.strictEqual(it.notGiven, true);
  assert.strictEqual(it.completed, false, "completed cleared");
  assert.strictEqual(it.submitted, false, "submitted cleared");
  assert.strictEqual(it.completedAt, "");
  assert.strictEqual(it.submittedAt, "");
  assert.strictEqual(it.status, "pending");
  assert.strictEqual(it.due, "2026-12-01", "due date kept");
  setItemStage(it, "submitted", true, "2026-12-12");
  assert.strictEqual(it.submitted, false, "stage buttons cannot set stages while not given");
  assert.strictEqual(itemFullyDone(it), false);
  assert.strictEqual(itemNeedsSubmit(it), false);
  assert.strictEqual(itemOverdue(it, "2026-12-12"), false, "never overdue while not given");
  setItemNotGiven(it, false);
  assert.strictEqual(it.notGiven, false);
  assert.strictEqual(it.status, "pending", "back to pending");
  assert.strictEqual(it.completed, false, "stages stay unticked");
  assert.strictEqual(itemOverdue(it, "2026-12-12"), true, "overdue again once given");
  /* exam items never carry the flag */
  const exam = { id: "2", kind: "internal", name: "Internal 1", status: "pending", notGiven: false };
  setItemNotGiven(exam, true);
  assert.strictEqual(exam.notGiven, false);
});
ok("sanitize: literal boolean only, stages cleared, exam items forced false, old data defaults false", () => {
  const clean = sanitizeState({ subjects: [{ id: "s", name: "CN", type: "Theory", items: [
    { id: "1", kind: "aba", name: "ABA", status: "done", completed: true,
      completedAt: "2026-12-10", submitted: true, submittedAt: "2026-12-11",
      notGiven: true, due: "2026-12-01", marks: "", notes: "" },
    { id: "2", kind: "report", name: "Report", status: "pending",
      notGiven: "yes", due: "", marks: "", notes: "" },
    { id: "3", kind: "coursera", name: "Coursera", status: "pending",
      notGiven: 1, due: "", marks: "", notes: "" },
    { id: "4", kind: "internal", name: "Internal 1", status: "attended",
      notGiven: true, marks: "18/20", due: "", notes: "" },
    { id: "5", kind: "project", name: "Project", status: "pending",
      due: "", marks: "", notes: "" }
  ] }], tasks: [] });
  const items = clean.subjects[0].items;
  assert.strictEqual(items[0].notGiven, true);
  assert.strictEqual(items[0].completed, false, "crafted stages cleared by notGiven");
  assert.strictEqual(items[0].submitted, false);
  assert.strictEqual(items[0].status, "pending");
  assert.strictEqual(items[1].notGiven, false, "bogus string sanitised");
  assert.strictEqual(items[2].notGiven, false, "bogus number sanitised");
  assert.strictEqual(items[3].notGiven, false, "exam item cannot be not-given");
  assert.strictEqual(items[3].status, "attended");
  assert.strictEqual(items[4].notGiven, false, "old data without field defaults false");
  /* repair mode (own vault) behaves the same */
  const repaired = sanitizeStateSafe({ subjects: [{ id: "s", name: "CN", type: "Theory", items: [
    { id: "1", kind: "aba", name: "ABA", status: "done", completed: true,
      submitted: true, notGiven: true, due: "", marks: "", notes: "" } ] }], tasks: [] });
  assert.strictEqual(repaired.subjects[0].items[0].notGiven, true);
  assert.strictEqual(repaired.subjects[0].items[0].submitted, false);
});
ok("stats exclude not-given from totals/overdue/need-submit, count separately", () => {
  const subjects = sanitizeState({ subjects: [
    { id: "s1", name: "CN", type: "Theory", items: [
      { id: "1", kind: "aba", name: "ABA", status: "pending", notGiven: true,
        due: "2026-12-01", marks: "", notes: "" },
      { id: "2", kind: "coursera", name: "Coursera", status: "in-progress",
        completed: true, completedAt: "2026-12-10", submitted: false,
        due: "2026-12-01", marks: "", notes: "" },
      { id: "3", kind: "module", name: "Module Test 1", status: "attended",
        due: "", marks: "", notes: "" }
    ] }], tasks: [] }).subjects;
  const stats = submissionStats(subjects, "2026-12-12");
  assert.strictEqual(stats.notGiven, 1);
  assert.strictEqual(stats.submissionItems, 1, "not-given excluded from submission total");
  assert.strictEqual(stats.totalItems, 2, "not-given excluded from progress denominator");
  assert.strictEqual(stats.completed, 1);
  assert.deepStrictEqual(stats.needSubmit.map((o) => o.itemName), ["Coursera"]);
  assert.deepStrictEqual(stats.overdue.map((o) => o.itemName), ["Coursera"],
    "past-due not-given ABA is not overdue");
});
ok("backup round-trip keeps notGiven; old backup defaults false", () => {
  const state = sanitizeState({ subjects: [{ id: "s", name: "CN", type: "Theory", items: [
    { id: "1", kind: "aba", name: "ABA", status: "pending", notGiven: true,
      due: "2026-12-20", marks: "", notes: "" } ] }], tasks: [], schemaVersion: 2 });
  const restored = sanitizeState(openBackup("12345678", makeBackup("12345678", state, 20000)));
  assert.strictEqual(restored.subjects[0].items[0].notGiven, true);
  assert.strictEqual(restored.subjects[0].items[0].due, "2026-12-20");
  const oldPayload = { subjects: [{ id: "s", name: "CN", type: "Theory", items: [
    { id: "1", kind: "aba", name: "ABA", status: "pending", due: "", marks: "", notes: "" } ] }],
    tasks: [], customTypes: {} };
  const migrated = sanitizeState(openBackup("12345678", makeBackup("12345678", oldPayload, 20000)));
  assert.strictEqual(migrated.subjects[0].items[0].notGiven, false);
});

console.log("Module test not given by teacher (v1.4.1)");
ok("module not-given: toggle clears attended/marks, sanitize literal-only, stats exclude, backup round-trip", () => {
  const mod = { id: "m1", kind: "module", name: "Module Test 1", status: "attended",
    marks: "15/20", notGiven: false, due: "", notes: "" };
  setItemNotGiven(mod, true);
  assert.strictEqual(mod.notGiven, true);
  assert.strictEqual(mod.status, "pending", "attended cleared");
  assert.strictEqual(mod.marks, "", "marks cleared");
  assert.strictEqual(itemFullyDone(mod), false);
  setItemNotGiven(mod, false);
  assert.strictEqual(mod.status, "pending", "back to pending when given");
  const clean = sanitizeState({ subjects: [{ id: "s", name: "CN", type: "Theory", items: [
    { id: "1", kind: "module", name: "Module Test 1", status: "attended",
      notGiven: true, marks: "15/20", due: "", notes: "" },
    { id: "2", kind: "module", name: "Module Test 2", status: "pending",
      notGiven: "yes", marks: "", due: "", notes: "" },
    { id: "3", kind: "module", name: "Module Test 3", status: "attended",
      due: "", marks: "", notes: "" }
  ] }], tasks: [] });
  const items = clean.subjects[0].items;
  assert.strictEqual(items[0].notGiven, true, "module may be not-given");
  assert.strictEqual(items[0].status, "pending", "crafted attended cleared");
  assert.strictEqual(items[0].marks, "", "crafted marks cleared");
  assert.strictEqual(items[1].notGiven, false, "bogus string sanitised");
  assert.strictEqual(items[2].notGiven, false, "old data defaults false");
  const stats = submissionStats(clean.subjects, "2026-12-12");
  assert.strictEqual(stats.moduleTotal, 2, "not-given excluded from module denominator");
  assert.strictEqual(stats.moduleAttended, 1);
  assert.strictEqual(stats.notGiven, 1);
  const restored = sanitizeState(openBackup("12345678",
    makeBackup("12345678", { subjects: clean.subjects, tasks: [], schemaVersion: 2 }, 20000)));
  assert.strictEqual(restored.subjects[0].items[0].notGiven, true, "backup round-trip keeps module notGiven");
});

console.log("\nAll " + passed + " security tests passed.");
