/* Paperwright Phase 2 spike: native Windows file-replacement helper. EXPERIMENTAL; not integrated into the app.
 * Reads ONE length-prefixed request on stdin (see CONTRACT.md), validates it, calls ReplaceFileW, and prints ONE ASCII result line.
 * No command line arguments are read, no shell is started, no network or process APIs are used, nothing is ever deleted.
 * NOT YET COMPILED OR RUN ON WINDOWS BY THE AUTHOR (the pure modules are unit-tested on Linux). Expect first-build fixes. */
#define WIN32_LEAN_AND_MEAN
#define UNICODE
#define _UNICODE
#include <windows.h>
#include <aclapi.h>
#include <string.h>
#include "pw_common.h"
#include "pw_path.h"
#include "pw_protocol.h"

/* ---- result states and exit codes ---- */
enum { EX_REPLACED = 0, EX_PARTIAL_META = 10, EX_NOT_REPLACED = 20, EX_AT_BACKUP = 30, EX_UNKNOWN = 40, EX_REJECTED = 50, EX_INTERNAL = 60 };

static char g_out[600];
static size_t g_outn;
static void put(const char *s) { while (*s && g_outn < sizeof g_out - 2) g_out[g_outn++] = *s++; }
static void put_u32(DWORD v) {
  char t[12]; int n = 0;
  if (v == 0) t[n++] = '0';
  while (v) { t[n++] = (char)('0' + v % 10); v /= 10; }
  while (n && g_outn < sizeof g_out - 2) g_out[g_outn++] = t[--n];
}
#if defined(__GNUC__)
#define PW_NORETURN __attribute__((noreturn))
#else
#define PW_NORETURN
#endif
static void finish(int code) PW_NORETURN;
static void reject(const char *reason, const char *field, DWORD win32) PW_NORETURN;
static void finish(int code) {
  HANDLE h = GetStdHandle(STD_OUTPUT_HANDLE);
  DWORD w;
  g_out[g_outn++] = '\n';
  if (h != NULL && h != INVALID_HANDLE_VALUE) WriteFile(h, g_out, (DWORD)g_outn, &w, NULL);
  ExitProcess((UINT)code);
}
static void reject(const char *reason, const char *field, DWORD win32) {
  g_outn = 0;
  put("PW1 state=rejected reason="); put(reason);
  put(" field="); put(field);
  put(" win32="); put_u32(win32);
  finish(EX_REJECTED);
}

/* ---- request input: bounded, binary ---- */
static uint8_t g_in[PW_MAX_REQUEST_BYTES + 1u];
static pw_request g_req;

static int read_all_stdin(size_t *len) { /* returns 1 if the input exceeded PW_MAX_REQUEST_BYTES */
  HANDLE h = GetStdHandle(STD_INPUT_HANDLE);
  size_t total = 0;
  if (h == NULL || h == INVALID_HANDLE_VALUE) { *len = 0; return 0; }
  for (;;) {
    DWORD want = (DWORD)(sizeof g_in - total), got = 0;
    if (want > 65536u) want = 65536u;
    if (want == 0) break;
    if (!ReadFile(h, g_in + total, want, &got, NULL) || got == 0) break; /* EOF or broken pipe */
    total += got;
    if (total > PW_MAX_REQUEST_BYTES) break;
  }
  *len = total;
  return total > PW_MAX_REQUEST_BYTES;
}

/* ---- path helpers ---- */
#define EXT_CAP (PW_MAX_PATH_UNITS + 16u)
static WCHAR g_ext[PW_FIELDS][EXT_CAP];
static WCHAR g_dir_ext[EXT_CAP];

static void make_ext(const pw_u16 *p, size_t n, WCHAR *out) { /* "\\?\" + validated drive-absolute path */
  size_t i;
  out[0] = L'\\'; out[1] = L'\\'; out[2] = L'?'; out[3] = L'\\';
  for (i = 0; i < n; i++) out[4 + i] = (WCHAR)p[i];
  out[4 + n] = 0;
}

typedef struct {
  int exists;   /* 1 yes, 0 no, -1 unknown (could not tell) */
  DWORD err;
  BY_HANDLE_FILE_INFORMATION bi;
  WCHAR final[EXT_CAP];
  int final_ok;
} finfo;

static void query(const WCHAR *ext, finfo *f, int directory) {
  HANDLE h;
  DWORD flags = FILE_FLAG_OPEN_REPARSE_POINT | (directory ? FILE_FLAG_BACKUP_SEMANTICS : 0);
  DWORD n;
  memset(f, 0, sizeof *f);
  h = CreateFileW(ext, FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL, OPEN_EXISTING, flags, NULL);
  if (h == INVALID_HANDLE_VALUE) {
    f->err = GetLastError();
    f->exists = (f->err == ERROR_FILE_NOT_FOUND || f->err == ERROR_PATH_NOT_FOUND) ? 0 : -1;
    return;
  }
  if (!GetFileInformationByHandle(h, &f->bi)) { f->err = GetLastError(); f->exists = -1; CloseHandle(h); return; }
  f->exists = 1;
  n = GetFinalPathNameByHandleW(h, f->final, EXT_CAP - 1, FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
  f->final_ok = (n > 0 && n < EXT_CAP - 1);
  CloseHandle(h);
}

static int same_path_ci(const WCHAR *a, const WCHAR *b) { return CompareStringOrdinal(a, -1, b, -1, TRUE) == CSTR_EQUAL; }
static int same_id(const finfo *a, const finfo *b) {
  return a->bi.dwVolumeSerialNumber == b->bi.dwVolumeSerialNumber && a->bi.nFileIndexHigh == b->bi.nFileIndexHigh && a->bi.nFileIndexLow == b->bi.nFileIndexLow;
}

/* ---- metadata snapshots ---- */
#define MAX_STREAMS 16
typedef struct { int supported; int overflow; int count; WCHAR name[MAX_STREAMS][64]; LONGLONG size[MAX_STREAMS]; } streams_t;
static void snap_streams(const WCHAR *ext, streams_t *s) {
  WIN32_FIND_STREAM_DATA d;
  HANDLE h;
  memset(s, 0, sizeof *s);
  h = FindFirstStreamW(ext, FindStreamInfoStandard, &d, 0);
  if (h == INVALID_HANDLE_VALUE) { s->supported = (GetLastError() == ERROR_HANDLE_EOF); return; }
  s->supported = 1;
  do {
    if (lstrcmpW(d.cStreamName, L"::$DATA") == 0) continue;          /* the unnamed data stream is the file content */
    if (s->count >= MAX_STREAMS || lstrlenW(d.cStreamName) >= 64) { s->overflow = 1; continue; }
    lstrcpyW(s->name[s->count], d.cStreamName); s->size[s->count] = d.StreamSize.QuadPart; s->count++;
  } while (FindNextStreamW(h, &d));
  FindClose(h);
}
static int streams_preserved(const streams_t *before, const streams_t *after) { /* every named stream of the original survives with the same size */
  int i, j;
  if (!before->supported || !after->supported || before->overflow || after->overflow) return 0;
  for (i = 0; i < before->count; i++) {
    int found = 0;
    for (j = 0; j < after->count; j++) if (lstrcmpW(before->name[i], after->name[j]) == 0 && before->size[i] == after->size[j]) found = 1;
    if (!found) return 0;
  }
  return 1;
}

#define ACL_CAP 65536u
typedef struct { int ok; int present; DWORD n; BYTE bytes[ACL_CAP]; } acl_t;
static void snap_acl(const WCHAR *ext, acl_t *a) { /* raw DACL bytes: equality means "unchanged", inequality means "differs", not "worse" */
  HANDLE h;
  PACL dacl = NULL;
  PSECURITY_DESCRIPTOR sd = NULL;
  ACL_SIZE_INFORMATION info;
  a->ok = 0; a->present = 0; a->n = 0;
  h = CreateFileW(ext, READ_CONTROL, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, NULL);
  if (h == INVALID_HANDLE_VALUE) return;
  if (GetSecurityInfo(h, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, NULL, NULL, &dacl, NULL, &sd) == ERROR_SUCCESS) {
    if (dacl == NULL) a->ok = 1;                                      /* null DACL: everyone allowed; recorded as "not present" */
    else if (GetAclInformation(dacl, &info, sizeof info, AclSizeInformation) && info.AclBytesInUse <= ACL_CAP) {
      memcpy(a->bytes, dacl, info.AclBytesInUse); a->n = info.AclBytesInUse; a->present = 1; a->ok = 1;
    }
  }
  if (sd) LocalFree(sd);
  CloseHandle(h);
}
static int acl_same(const acl_t *a, const acl_t *b) { return a->ok && b->ok && a->present == b->present && a->n == b->n && (a->n == 0 || memcmp(a->bytes, b->bytes, a->n) == 0); }

/* ---- main ---- */
static finfo f_target, f_repl, f_backup, f_dir, f_after_t, f_after_r, f_after_b;
static streams_t s_before, s_after;
static acl_t a_before, a_after;

static void validate_file(const finfo *f, const char *field_unopenable, const char *field) {
  if (f->exists != 1) reject(field_unopenable, field, f->err);
  if (f->bi.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) reject("not-regular-file", field, 0);
  if (f->bi.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) reject("reparse-point", field, 0);   /* symlinks, junctions, cloud placeholders, etc. */
  if (f->bi.nNumberOfLinks != 1) reject("hardlinked", field, 0);                                  /* ReplaceFile would silently break the link set */
}

int main(void) {
  static const char *const FIELD[3] = { "target", "replacement", "backup" };
  size_t inlen = 0, i, last;
  int over, have_backup;
  pw_req_status rs;
  BOOL ok;
  DWORD err, call_err;
  HANDLE dir_handle;
  int meta_ct, meta_ads, meta_acl, meta_ok;

  over = read_all_stdin(&inlen);
  if (over) reject("oversized", "request", 0);
  rs = pw_parse_request(g_in, inlen, &g_req);
  if (rs != PW_REQ_OK) reject(pw_req_status_token(rs), "request", 0);
  have_backup = g_req.has_backup;

  /* lexical validation of every path */
  for (i = 0; i < PW_FIELDS; i++) {
    pw_path_status ps;
    if (i == 2 && !have_backup) continue;
    ps = pw_validate_path(g_req.path[i], g_req.len[i]);
    if (ps != PW_PATH_OK) reject(pw_path_status_token(ps), FIELD[i], 0);
  }
  /* policy: only *.pdf targets, app-pattern temp name, same directory, distinct names, backup is *.pdf or *.bak */
  if (!pw_has_suffix_ci(g_req.path[0], g_req.len[0], ".pdf")) reject("not-pdf-target", "target", 0);
  if (!pw_is_temp_name(g_req.path[1], g_req.len[1])) reject("bad-replacement-name", "replacement", 0);
  if (!pw_same_dir(g_req.path[0], g_req.len[0], g_req.path[1], g_req.len[1])) reject("different-directory", "replacement", 0);
  if (have_backup) {
    if (!pw_same_dir(g_req.path[0], g_req.len[0], g_req.path[2], g_req.len[2])) reject("different-directory", "backup", 0);
    if (pw_same_name(g_req.path[0], g_req.len[0], g_req.path[2], g_req.len[2]) || pw_same_name(g_req.path[1], g_req.len[1], g_req.path[2], g_req.len[2])) reject("same-name", "backup", 0);
    if (!pw_has_suffix_ci(g_req.path[2], g_req.len[2], ".pdf") && !pw_has_suffix_ci(g_req.path[2], g_req.len[2], ".bak")) reject("bad-backup-name", "backup", 0);
  }
  for (i = 0; i < PW_FIELDS; i++) if (i != 2 || have_backup) make_ext(g_req.path[i], g_req.len[i], g_ext[i]);

  /* the parent directory: must be a real directory (not a reparse point), and its OS-resolved path must equal the lexical path.
   * The handle stays open WITHOUT delete sharing until the end, so the directory cannot be renamed or replaced meanwhile. */
  last = pw_last_sep(g_req.path[0], g_req.len[0]);
  { size_t dl = (last == 2) ? 3 : last; make_ext(g_req.path[0], dl, g_dir_ext); }
  dir_handle = CreateFileW(g_dir_ext, FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE, NULL, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, NULL);
  if (dir_handle == INVALID_HANDLE_VALUE) reject("directory-open-failed", "target", GetLastError());
  memset(&f_dir, 0, sizeof f_dir);
  if (!GetFileInformationByHandle(dir_handle, &f_dir.bi)) reject("directory-open-failed", "target", GetLastError());
  if (!(f_dir.bi.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) || (f_dir.bi.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)) reject("directory-is-reparse", "target", 0);
  { DWORD n = GetFinalPathNameByHandleW(dir_handle, f_dir.final, EXT_CAP - 1, FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
    if (n == 0 || n >= EXT_CAP - 1) reject("path-resolves-elsewhere", "target", GetLastError());
    /* the final path of a root has a trailing backslash, others do not; g_dir_ext was built the same way */
    if (!same_path_ci(f_dir.final, g_dir_ext)) reject("path-resolves-elsewhere", "target", 0); }

  /* the files: exist, regular, single link, resolved path equals lexical path, same volume */
  query(g_ext[0], &f_target, 0); validate_file(&f_target, "target-open-failed", "target");
  query(g_ext[1], &f_repl, 0);   validate_file(&f_repl, "replacement-open-failed", "replacement");
  if (!f_target.final_ok || !same_path_ci(f_target.final, g_ext[0])) reject("path-resolves-elsewhere", "target", 0);
  if (!f_repl.final_ok || !same_path_ci(f_repl.final, g_ext[1])) reject("path-resolves-elsewhere", "replacement", 0);
  if (f_target.bi.dwVolumeSerialNumber != f_repl.bi.dwVolumeSerialNumber) reject("volume-mismatch", "replacement", 0);
  if (same_id(&f_target, &f_repl)) reject("same-file", "replacement", 0);
  if (have_backup) {
    query(g_ext[2], &f_backup, 0);
    if (f_backup.exists != 0) reject("backup-exists", "backup", f_backup.err);   /* never overwrite an earlier backup; unknown counts as exists */
  }

  /* snapshot what must survive */
  snap_streams(g_ext[0], &s_before);
  snap_acl(g_ext[0], &a_before);

  /* the replace: no IGNORE flags, so a failed ACL/stream merge is an error and not a silent loss */
  SetLastError(0);
  ok = ReplaceFileW(g_ext[0], g_ext[1], have_backup ? g_ext[2] : NULL, 0, NULL, NULL);
  call_err = ok ? 0 : GetLastError();

  /* observe what really happened; never trust the return value alone */
  query(g_ext[0], &f_after_t, 0);
  query(g_ext[1], &f_after_r, 0);
  if (have_backup) query(g_ext[2], &f_after_b, 0); else f_after_b.exists = 0;

  g_outn = 0;
  if (ok) {
    int identity_ok = (f_after_t.exists == 1 && same_id(&f_after_t, &f_repl)) && f_after_r.exists == 0 &&
                      (!have_backup || (f_after_b.exists == 1 && same_id(&f_after_b, &f_target)));
    if (!identity_ok) {
      put("PW1 state=unknown-reread-required win32=0 stage=verify exists=T"); put_u32((DWORD)(f_after_t.exists < 0 ? 9 : f_after_t.exists));
      put("R"); put_u32((DWORD)(f_after_r.exists < 0 ? 9 : f_after_r.exists)); put("B"); put_u32((DWORD)(f_after_b.exists < 0 ? 9 : f_after_b.exists));
      put(" (9 = unknown)");
      finish(EX_UNKNOWN);
    }
    snap_streams(g_ext[0], &s_after);
    snap_acl(g_ext[0], &a_after);
    meta_ct = (CompareFileTime(&f_target.bi.ftCreationTime, &f_after_t.bi.ftCreationTime) == 0);
    meta_ads = streams_preserved(&s_before, &s_after);
    meta_acl = acl_same(&a_before, &a_after);
    meta_ok = meta_ct && meta_ads && meta_acl;
    put("PW1 state="); put(meta_ok ? "replaced" : "replaced-metadata-partial");
    put(" win32=0 stage=done meta=");
    if (meta_ok) put("ok");
    else { if (!meta_ct) put("creation,"); if (!meta_ads) put("streams,"); if (!meta_acl) put("acl,"); g_outn--; }
    put(" ads="); put(s_before.supported ? "supported" : "unsupported");
    finish(meta_ok ? EX_REPLACED : EX_PARTIAL_META);
  }

  /* failure: classify from observation (the documented partial-failure codes 1175, 1176, 1177 are reported as numbers, not trusted for state) */
  put("PW1 state=");
  err = call_err;
  if (f_after_t.exists == 1 && same_id(&f_after_t, &f_target) && f_after_t.bi.ftLastWriteTime.dwLowDateTime == f_target.bi.ftLastWriteTime.dwLowDateTime &&
      f_after_t.bi.ftLastWriteTime.dwHighDateTime == f_target.bi.ftLastWriteTime.dwHighDateTime && f_after_t.bi.nFileSizeLow == f_target.bi.nFileSizeLow &&
      f_after_t.bi.nFileSizeHigh == f_target.bi.nFileSizeHigh && f_after_r.exists == 1 && same_id(&f_after_r, &f_repl) && f_after_b.exists == 0) {
    put("not-replaced-original-intact"); put(" win32="); put_u32(err); put(" stage=replace");
    finish(EX_NOT_REPLACED);
  }
  if (have_backup && f_after_t.exists == 0 && f_after_b.exists == 1 && same_id(&f_after_b, &f_target) && f_after_r.exists == 1 && same_id(&f_after_r, &f_repl)) {
    put("original-at-backup-new-at-temp"); put(" win32="); put_u32(err); put(" stage=replace");
    finish(EX_AT_BACKUP);
  }
  put("unknown-reread-required"); put(" win32="); put_u32(err); put(" stage=replace exists=T");
  put_u32((DWORD)(f_after_t.exists < 0 ? 9 : f_after_t.exists)); put("R"); put_u32((DWORD)(f_after_r.exists < 0 ? 9 : f_after_r.exists));
  put("B"); put_u32((DWORD)(f_after_b.exists < 0 ? 9 : f_after_b.exists)); put(" (9 = unknown)");
  finish(EX_UNKNOWN);
  return EX_INTERNAL; /* not reached */
}
