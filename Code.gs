/**
 * Mere Tasks - Google Apps Script backend
 *
 * Ye script Google Sheet ke andar bind hoti hai (Extensions > Apps Script).
 * Tasks "Tasks" sheet me save hote hain, uploaded material Google Drive ke
 * "Mere Tasks Files" folder me.
 *
 * Deploy: Deploy > New deployment > Web app
 *   Execute as: Me
 *   Who has access: Anyone
 */

// 1) Isko apna secret password bana lo. Wahi app ki Settings me daalna.
var KEY = 'BADAL-DO-APNA-SECRET';

// 2) Optional. Script Sheet ke andar se nahi bani ho to yahan apni Sheet ki ID daal sakte ho
//    (Sheet ke link me /d/ aur /edit ke beech wala lamba hissa). Khali chhodo to script khud "Mere Tasks" Sheet bana legi.
var SHEET_ID = '';

var SHEET_NAME = 'Tasks';
var FOLDER_NAME = 'Mere Tasks Files';
var HEADERS = ['id', 'name', 'category', 'done', 'createdAt', 'doneAt', 'files', 'updatedAt'];
var MAX_FILES_PER_TASK = 5;
var MAX_B64_LENGTH = 14 * 1024 * 1024; // ~10 MB file

function doGet() {
  return out_({ ok: true, message: 'Mere Tasks API chal raha hai' });
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  try {
    var req = JSON.parse(e.postData.contents);
    if (req.key !== KEY) return out_({ ok: false, error: 'bad_key' });
    lock.waitLock(20000);
    return out_(route_(req));
  } catch (err) {
    return out_({ ok: false, error: 'server: ' + err });
  } finally {
    try { lock.releaseLock(); } catch (ignore) {}
  }
}

function route_(req) {
  switch (req.action) {
    case 'ping':   return { ok: true };
    case 'list':   return { ok: true, tasks: readAll_().map(publicTask_) };
    case 'add':    return addTask_(req);
    case 'toggle': return toggleTask_(req);
    case 'update': return updateTask_(req);
    case 'delete': return deleteTask_(req);
    default:       return { ok: false, error: 'unknown_action' };
  }
}

/* ---------- actions ---------- */

function addTask_(req) {
  var t = req.task || {};
  if (!t.id || !String(t.name || '').trim()) return { ok: false, error: 'name_required' };
  var found = findRow_(t.id);
  if (found) return { ok: true, task: publicTask_(found.task) }; // retry safe

  var files = saveFiles_(req.files || [], 0);
  var now = Date.now();
  var task = {
    id: String(t.id),
    name: clean_(t.name, 120),
    category: clean_(t.category || 'General', 30),
    done: false,
    createdAt: Number(t.createdAt) || now,
    doneAt: '',
    files: files,
    updatedAt: now
  };
  sheet_().appendRow(toRow_(task));
  return { ok: true, task: publicTask_(task) };
}

function toggleTask_(req) {
  var f = findRow_(req.id);
  if (!f) return { ok: true }; // already gone
  var done = !!req.done;
  f.task.done = done;
  f.task.doneAt = done ? Date.now() : '';
  f.task.updatedAt = Date.now();
  writeRow_(f.row, f.task);
  return { ok: true, task: publicTask_(f.task) };
}

function updateTask_(req) {
  var f = findRow_(req.id);
  if (!f) return { ok: false, error: 'not_found' };
  var task = f.task;
  if (req.name != null && String(req.name).trim()) task.name = clean_(req.name, 120);
  if (req.category != null) task.category = clean_(req.category || 'General', 30);

  var remove = req.removeFileIds || [];
  task.files = task.files.filter(function (x) {
    if (remove.indexOf(x.id) < 0) return true;
    trashFile_(x.id);
    return false;
  });
  var newFiles = saveFiles_(req.files || [], task.files.length);
  task.files = task.files.concat(newFiles);
  task.updatedAt = Date.now();
  writeRow_(f.row, task);
  return { ok: true, task: publicTask_(task) };
}

function deleteTask_(req) {
  var f = findRow_(req.id);
  if (!f) return { ok: true };
  f.task.files.forEach(function (x) { trashFile_(x.id); });
  sheet_().deleteRow(f.row);
  return { ok: true };
}

/* ---------- sheet helpers ---------- */

// Sheet dhundhne ka tarika (upar se neeche):
//  1. Script Sheet ke andar se bani hai (Extensions > Apps Script): wahi Sheet.
//  2. SHEET_ID upar bhari hai: wo Sheet.
//  3. Pehle ban chuki Sheet ki ID Script Properties me saved hai: wahi Sheet.
//  4. Kuch nahi mila (standalone script): Drive me "Mere Tasks" naam ki nayi Sheet bana deta hai.
function spreadsheet_() {
  var active = SpreadsheetApp.getActiveSpreadsheet();
  if (active) return active;
  var props = PropertiesService.getScriptProperties();
  var id = SHEET_ID || props.getProperty('SHEET_ID');
  if (id) return SpreadsheetApp.openById(id);
  var created = SpreadsheetApp.create('Mere Tasks');
  props.setProperty('SHEET_ID', created.getId());
  return created;
}

function sheet_() {
  var ss = spreadsheet_();
  var sh = ss.getSheetByName(SHEET_NAME);
  if (!sh) sh = ss.insertSheet(SHEET_NAME);
  if (sh.getLastRow() === 0) {
    sh.appendRow(HEADERS);
    sh.setFrozenRows(1);
  }
  return sh;
}

function toRow_(t) {
  return [t.id, t.name, t.category, !!t.done, t.createdAt, t.doneAt, JSON.stringify(t.files || []), t.updatedAt];
}

function fromRow_(r) {
  var files = [];
  try { files = JSON.parse(r[6] || '[]'); } catch (e) { files = []; }
  return {
    id: String(r[0]),
    name: String(r[1]),
    category: String(r[2] || 'General'),
    done: r[3] === true || String(r[3]).toUpperCase() === 'TRUE',
    createdAt: Number(r[4]) || 0,
    doneAt: r[5] === '' ? '' : Number(r[5]),
    files: files,
    updatedAt: Number(r[7]) || 0
  };
}

function readAll_() {
  var sh = sheet_();
  var n = sh.getLastRow() - 1;
  if (n < 1) return [];
  return sh.getRange(2, 1, n, HEADERS.length).getValues()
    .filter(function (r) { return r[0] !== ''; })
    .map(fromRow_);
}

function findRow_(id) {
  var sh = sheet_();
  var n = sh.getLastRow() - 1;
  if (n < 1) return null;
  var ids = sh.getRange(2, 1, n, 1).getValues();
  for (var i = 0; i < ids.length; i++) {
    if (String(ids[i][0]) === String(id)) {
      var row = i + 2;
      var r = sh.getRange(row, 1, 1, HEADERS.length).getValues()[0];
      return { row: row, task: fromRow_(r) };
    }
  }
  return null;
}

function writeRow_(row, task) {
  sheet_().getRange(row, 1, 1, HEADERS.length).setValues([toRow_(task)]);
}

function publicTask_(t) {
  return {
    id: t.id, name: t.name, category: t.category, done: !!t.done,
    createdAt: t.createdAt, doneAt: t.doneAt === '' ? null : t.doneAt,
    files: (t.files || []).map(function (x) {
      return { id: x.id, name: x.name, mime: x.mime, size: x.size, url: x.url };
    })
  };
}

/* ---------- drive helpers ---------- */

function folder_() {
  var it = DriveApp.getFoldersByName(FOLDER_NAME);
  return it.hasNext() ? it.next() : DriveApp.createFolder(FOLDER_NAME);
}

function saveFiles_(files, alreadyCount) {
  var saved = [];
  if (!files.length) return saved;
  if (alreadyCount + files.length > MAX_FILES_PER_TASK) throw 'Ek task me max ' + MAX_FILES_PER_TASK + ' files';
  var folder = folder_();
  files.forEach(function (f) {
    if (!f || !f.data) return;
    if (f.data.length > MAX_B64_LENGTH) throw 'File bahut badi hai: ' + f.name;
    var mime = String(f.mime || 'application/octet-stream');
    var name = clean_(f.name || 'file', 80).replace(/[\\/:*?"<>|]/g, '_');
    var blob = Utilities.newBlob(Utilities.base64Decode(f.data), mime, name);
    var file = folder.createFile(blob);
    file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
    saved.push({
      id: file.getId(),
      name: name,
      mime: mime,
      size: file.getSize(),
      url: 'https://drive.google.com/file/d/' + file.getId() + '/view'
    });
  });
  return saved;
}

function trashFile_(id) {
  try { DriveApp.getFileById(id).setTrashed(true); } catch (e) {}
}

/* ---------- misc ---------- */

function clean_(s, max) {
  return String(s == null ? '' : s).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
}

function out_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
